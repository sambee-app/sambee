import { alpha, type Theme } from "@mui/material";
import type { SystemStyleObject } from "@mui/system";
import { getFocusAccentColor, getSearchHighlightColors } from "../../theme/commonStyles";
import { FINE_POINTER_HOVER_MEDIA } from "../../theme/constants";
import { resolveThemePalette } from "../../theme/palette";
import type { ThemeConfig } from "../../theme/types";
import { BASE_TABLE } from "./tableConstants";

const LAYER = { STICKY_COLUMN: 1, EDITOR: 2, STICKY_GROUP: 3, STICKY_ROW: 4, HEADER: 5 } as const;
const ACTIVE_OUTLINE_PX = 2;
const MOVE_TARGET_PX = 4;
const TINT_OPACITY = { light: { hover: 0.04, active: 0.07 }, dark: { hover: 0.06, active: 0.1 } } as const;
const VERTICAL_BORDER_OPACITY = 0.4;
/** Paints a transparent color on the opaque background. Sticky cells must hide the cells below them. */
const tint = (color: string) => `linear-gradient(${color}, ${color})`;

/**
 * One style object for the complete table. The cells use class names, because a styled component for
 * each cell is too slow while the user scrolls.
 */
export function getBaseTableStyles(theme: Theme, themeConfig: ThemeConfig): SystemStyleObject<Theme> {
  const { palette } = theme;
  const opacity = TINT_OPACITY[palette.mode];
  const separator = `${BASE_TABLE.CELL_BORDER_PX}px solid ${alpha(palette.text.primary, 0.12)}`;
  const quietSeparator = `${BASE_TABLE.CELL_BORDER_PX}px solid ${alpha(palette.text.primary, 0.12 * VERTICAL_BORDER_OPACITY)}`;
  const accent = getFocusAccentColor(theme);

  return {
    position: "relative",
    flex: 1,
    minHeight: 0,
    overflow: "auto",
    display: "flex",
    flexDirection: "column",
    outline: "none",
    fontSize: "0.875rem",
    lineHeight: `${BASE_TABLE.LINE_HEIGHT_PX}px`,
    color: palette.text.primary,
    backgroundColor: palette.background.default,
    userSelect: "none",
    WebkitTapHighlightColor: "transparent",

    "& .base-header, & .base-summaries": {
      position: "sticky",
      zIndex: LAYER.HEADER,
      flexShrink: 0,
      minWidth: "100%",
      backgroundColor: palette.background.paper,
      color: palette.text.secondary,
    },
    "& .base-header": { top: 0, borderBottom: separator, fontSize: "0.8125rem", fontWeight: 600 },
    "& .base-summaries": { bottom: 0, zIndex: LAYER.STICKY_ROW, borderTop: separator, fontSize: "0.8125rem" },
    "& .base-body": { position: "relative", flex: "1 0 auto", minWidth: "100%" },

    "& .base-row": {
      position: "absolute",
      insetInlineStart: 0,
      minWidth: "100%",
      boxSizing: "border-box",
      borderBottom: quietSeparator,
      backgroundColor: palette.background.default,
    },
    "& .base-row-active": { backgroundImage: tint(alpha(palette.primary.main, opacity.active)) },
    [FINE_POINTER_HOVER_MEDIA]: {
      "& .base-row:hover:not(.base-row-active), & .base-header .base-cell:hover": {
        backgroundImage: tint(alpha(palette.text.primary, opacity.hover)),
      },
      "& .base-resize:hover::after": { backgroundColor: accent },
      "& .base-link:not(.base-link-missing):hover": { textDecoration: "underline" },
    },
    "& .base-row-editing": { zIndex: LAYER.EDITOR },

    "& .base-group": {
      backgroundColor: palette.background.paper,
      color: palette.text.secondary,
      cursor: "pointer",
    },
    "& .base-group-sticky": { position: "sticky", zIndex: LAYER.STICKY_GROUP, borderBottom: separator },
    "& .base-group-title": {
      display: "flex",
      alignItems: "center",
      gap: "6px",
      minWidth: 0,
      color: palette.text.primary,
      fontWeight: 600,
    },
    "& .base-group-title > svg": { flexShrink: 0, width: 20, height: 20, fill: "currentColor", marginInlineStart: "-4px" },
    "& .base-group-collapsed > svg": { transform: "rotate(-90deg)" },
    "&[dir='rtl'] .base-group-collapsed > svg": { transform: "rotate(90deg)" },
    "& .base-group-count": { color: palette.text.secondary, fontWeight: 400, fontVariantNumeric: "tabular-nums" },

    "& .base-cell": {
      position: "absolute",
      insetBlock: 0,
      boxSizing: "border-box",
      display: "flex",
      alignItems: "center",
      gap: `${BASE_TABLE.ICON_GAP_PX}px`,
      padding: `0 ${BASE_TABLE.CELL_PADDING_PX}px`,
      borderInlineEnd: quietSeparator,
      overflow: "hidden",
    },
    // In high rows, the text starts at the top, so that the cells of a row have the same first line.
    "& .base-tall .base-cell": { alignItems: "flex-start", paddingBlock: "6px" },
    "& .base-cell-sticky": {
      position: "sticky",
      insetInlineStart: 0,
      height: "100%",
      zIndex: LAYER.STICKY_COLUMN,
      backgroundColor: "inherit",
      backgroundImage: "inherit",
      borderInlineEnd: separator,
    },
    "& .base-cell-number": { justifyContent: "flex-end", fontVariantNumeric: "tabular-nums" },
    "& .base-cell-date, & .base-cell-datetime": { fontVariantNumeric: "tabular-nums" },
    "& .base-cell-checkbox": { justifyContent: "center" },
    "& .base-cell-active": { outline: `${ACTIVE_OUTLINE_PX}px solid ${alpha(accent, 0.45)}`, outlineOffset: -ACTIVE_OUTLINE_PX },
    "&:focus-visible .base-cell-active, &:focus .base-cell-active, &:focus-within .base-cell-active": { outlineColor: accent },
    // States of a cell use only colors and outlines. They must never move the content.
    "& .base-cell-failed": {
      outline: `${ACTIVE_OUTLINE_PX}px dashed ${palette.error.main}`,
      outlineOffset: -ACTIVE_OUTLINE_PX,
      backgroundImage: tint(alpha(palette.error.main, 0.12)),
    },

    "& .base-header .base-cell": {
      gap: `${BASE_TABLE.SORT_GAP_PX}px`,
      cursor: "pointer",
    },
    // All headers start at the same position, also above numbers and checkboxes. Only then, the sort arrow at the end
    // never moves the name of a column.
    "& .base-heading": {
      flex: 1,
      minWidth: 0,
      display: "flex",
      alignItems: "center",
      gap: `${BASE_TABLE.HEADER_ICON_GAP_PX}px`,
    },
    "& .base-column-icon": { flexShrink: 0, fontSize: BASE_TABLE.HEADER_ICON_PX, opacity: 0.8 },
    "& .base-header .base-cell-sticky": { backgroundColor: palette.background.paper, backgroundImage: "none" },
    // With several sort keys, the number is below or above the arrow. Thus, it needs no additional width.
    "& .base-sort": {
      flexShrink: 0,
      display: "flex",
      flexDirection: "column",
      alignItems: "center",
      gap: "2px",
      width: BASE_TABLE.SORT_ARROW_PX,
      marginInlineEnd: `-${BASE_TABLE.SORT_OVERLAP_PX}px`,
      color: accent,
      fontSize: "0.625rem",
      lineHeight: 1,
      fontVariantNumeric: "tabular-nums",
      "& > svg": { width: "100%", fill: "currentColor", transform: "rotate(180deg)" },
    },
    "& .base-sort-descending": { flexDirection: "column-reverse", "& > svg": { transform: "none" } },
    "& .base-resize": {
      position: "absolute",
      insetBlock: 0,
      insetInlineEnd: 0,
      width: BASE_TABLE.RESIZE_HANDLE_PX,
      cursor: "col-resize",
      touchAction: "none",
      "&::after": { content: '""', position: "absolute", insetBlock: 6, insetInlineEnd: 0, width: 2 },
    },
    "& .base-resizing::after": { backgroundColor: accent },
    "&.base-moving, &.base-moving .base-header .base-cell": { cursor: "grabbing" },
    "& .base-cell-moving": { opacity: 0.5 },
    // The border is also visible with forced colors.
    "& .base-move-target": {
      position: "absolute",
      top: 0,
      zIndex: LAYER.STICKY_COLUMN + 1,
      borderInlineStart: `${MOVE_TARGET_PX}px solid ${accent}`,
      marginInlineStart: `-${MOVE_TARGET_PX / 2}px`,
      pointerEvents: "none",
    },

    "& .base-text": { minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
    "& .base-cell.base-summary": {
      flexDirection: "column",
      alignItems: "flex-start",
      justifyContent: "center",
      gap: 0,
      "& > .base-text": { maxWidth: "100%" },
    },
    "& .base-cell-number.base-summary": { alignItems: "flex-end" },
    "& .base-cell-checkbox.base-summary": { alignItems: "center" },
    "& .base-summary-label": {
      fontSize: `${BASE_TABLE.SUMMARY_LABEL_FONT_PX}px`,
      lineHeight: `${BASE_TABLE.SUMMARY_LABEL_LINE_PX}px`,
    },
    "& .base-summary-value": { color: palette.text.primary, fontWeight: 600 },
    "& .base-tall .base-text, &.base-compact .base-row .base-cell-name .base-text": {
      whiteSpace: "normal",
      overflowWrap: "anywhere",
      display: "-webkit-box",
      WebkitBoxOrient: "vertical",
      WebkitLineClamp: "var(--base-lines)",
    },
    // The name column is narrow on phones, but the rows are high enough for two lines.
    "&.base-compact .base-row:not(.base-tall) .base-cell-name .base-text": { WebkitLineClamp: "2" },
    "& .base-icon": {
      flexShrink: 0,
      width: BASE_TABLE.ICON_PX,
      height: BASE_TABLE.ICON_PX,
      color: palette.text.secondary,
      fill: "currentColor",
    },
    "& .base-check": { width: 20, height: 20, color: palette.text.secondary, fill: "currentColor", cursor: "pointer" },
    "& .base-check-on": { color: accent },
    "& .base-link": { color: resolveThemePalette(themeConfig).link.main, cursor: "pointer" },
    "& .base-cell-sticky .base-link": { color: palette.text.primary, fontWeight: 500 },
    "& .base-link.base-link-missing": {
      color: palette.text.secondary,
      cursor: "default",
      textDecoration: "underline dashed",
      textUnderlineOffset: "3px",
    },
    "& .base-error": {
      color: palette.error.main,
      borderBottom: "1px dotted currentColor",
      cursor: "help",
    },
    "& .base-chips": { display: "flex", flexWrap: "wrap", gap: `${BASE_TABLE.CHIP_GAP_PX}px`, minWidth: 0 },
    "& .base-chip": {
      display: "block",
      boxSizing: "border-box",
      maxWidth: "100%",
      height: BASE_TABLE.LINE_HEIGHT_PX,
      lineHeight: `${BASE_TABLE.LINE_HEIGHT_PX - 2}px`,
      padding: `0 ${BASE_TABLE.CHIP_PADDING_PX}px`,
      borderRadius: "10px",
      border: `1px solid ${alpha(palette.text.primary, 0.14)}`,
      backgroundColor: alpha(palette.text.primary, 0.05),
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
    },
    "& .base-chip-more": { flexShrink: 0, borderColor: "transparent", backgroundColor: "transparent", color: palette.text.secondary },
    "& mark": { backgroundColor: getSearchHighlightColors(theme, themeConfig).otherMatches, color: "inherit" },

    // The editor can be larger than its cell, for example for a list with several lines.
    "& .base-cell-editing": { overflow: "visible", padding: 0, outline: "none", zIndex: LAYER.EDITOR },
    "& .base-editor": {
      position: "absolute",
      insetInlineStart: 0,
      top: 0,
      minWidth: "100%",
      boxSizing: "border-box",
      backgroundColor: palette.background.paper,
      outline: `${ACTIVE_OUTLINE_PX}px solid ${accent}`,
      outlineOffset: -ACTIVE_OUTLINE_PX,
      boxShadow: theme.shadows[4],
    },
    "& .base-editor .MuiInputBase-root": {
      font: "inherit",
      flexWrap: "wrap",
      gap: "4px",
      minHeight: "100%",
      padding: `4px ${BASE_TABLE.CELL_PADDING_PX}px`,
    },
    "& .base-editor .MuiInputBase-input": { height: BASE_TABLE.LINE_HEIGHT_PX, padding: 0, flex: 1, minWidth: 60 },
  };
}
