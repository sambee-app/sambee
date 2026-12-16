import ShortcutIcon from "@mui/icons-material/Shortcut";
import { Box, useTheme } from "@mui/material";
import { getFileIcon } from "../../utils/fileIcons";
import { renderSharedStatusGlyph, resolveInvertedBadgeColors, SYMBOL_BADGE_RADIUS } from "../ToolbarStatusBadge";

export const FILE_SELECTION_ICON_BASE_CLASS = "sambee-file-selection-icon-base";
export const FILE_SELECTION_HOVER_BADGE_CLASS = "sambee-file-selection-hover-badge";
export const FILE_SELECTION_UNSELECTED_BADGE_CLASS = "sambee-file-selection-unselected-badge";
export const FILE_SELECTION_CUTOUT_MASK_VAR = "--sambee-file-selection-cutout-mask";

const COMPACT_ICON_THRESHOLD_PX = 26;
const BADGE_VIEW_BOX = `${-SYMBOL_BADGE_RADIUS} ${-SYMBOL_BADGE_RADIUS} ${SYMBOL_BADGE_RADIUS * 2} ${SYMBOL_BADGE_RADIUS * 2}`;
const UNSELECTED_RING_RADIUS = 6.5;
const UNSELECTED_RING_STROKE_WIDTH = 1.75;

interface SelectionBadgeGeometry {
  badgeSizePx: number;
  overhangPx: number;
  cutoutHaloPx: number;
  maskFeatherPx: number;
}

const STANDARD_BADGE_GEOMETRY: SelectionBadgeGeometry = {
  badgeSizePx: 13,
  overhangPx: 2,
  cutoutHaloPx: 1.5,
  maskFeatherPx: 0.5,
};

const COMPACT_BADGE_GEOMETRY: SelectionBadgeGeometry = {
  badgeSizePx: 14,
  overhangPx: 2,
  cutoutHaloPx: 1.75,
  maskFeatherPx: 0.5,
};

export type FileSelectionVisualState = "idle" | "unselected" | "selected";

interface FileSelectionIconProps {
  filename: string;
  isDirectory: boolean;
  isShortcut?: boolean;
  iconSize: number;
  isSelected: boolean;
  selectionMode: boolean;
  /** Render the hidden hover/focus ring overlay so desktop pointer/focus CSS can reveal it without re-rendering. */
  showHoverAffordance?: boolean;
}

function getBadgeGeometry(iconSize: number): SelectionBadgeGeometry {
  return iconSize >= COMPACT_ICON_THRESHOLD_PX ? COMPACT_BADGE_GEOMETRY : STANDARD_BADGE_GEOMETRY;
}

function buildCutoutMask(iconSize: number, geometry: SelectionBadgeGeometry, isRtl: boolean): string {
  const badgeRadius = geometry.badgeSizePx / 2;
  const centerFromEnd = iconSize + geometry.overhangPx - badgeRadius;
  const centerX = isRtl ? iconSize - centerFromEnd : centerFromEnd;
  const centerY = centerFromEnd;
  const innerRadius = badgeRadius + geometry.cutoutHaloPx;
  const outerRadius = innerRadius + geometry.maskFeatherPx;
  return `radial-gradient(circle at ${centerX}px ${centerY}px, transparent ${innerRadius}px, black ${outerRadius}px)`;
}

/**
 * Renders a regular file or shortcut icon with an optional bottom-end selection
 * badge and a transparent circular cutout halo so the base icon stays visible
 * without introducing any layout shift.
 */
export function FileSelectionIcon({
  filename,
  isDirectory,
  isShortcut = false,
  iconSize,
  isSelected,
  selectionMode,
  showHoverAffordance = false,
}: FileSelectionIconProps) {
  const theme = useTheme();
  const isRtl = theme.direction === "rtl";
  const geometry = getBadgeGeometry(iconSize);
  const visualState: FileSelectionVisualState = isSelected ? "selected" : selectionMode ? "unselected" : "idle";
  const cutoutMask = buildCutoutMask(iconSize, geometry, isRtl);
  const badgeColors = resolveInvertedBadgeColors(theme, theme.palette.text.primary);
  const hasVisibleBadge = visualState !== "idle";
  const shouldRenderHoverRing = visualState === "idle" && showHoverAffordance;

  const badgePositionSx = {
    position: "absolute" as const,
    insetBlockEnd: -geometry.overhangPx,
    insetInlineEnd: -geometry.overhangPx,
    width: geometry.badgeSizePx,
    height: geometry.badgeSizePx,
    pointerEvents: "none" as const,
    overflow: "visible" as const,
  };

  return (
    <Box
      data-file-selection-state={visualState}
      sx={{
        position: "relative",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: iconSize,
        height: iconSize,
        flexShrink: 0,
        overflow: "visible",
        [FILE_SELECTION_CUTOUT_MASK_VAR]: cutoutMask,
      }}
    >
      <Box
        className={FILE_SELECTION_ICON_BASE_CLASS}
        data-cutout-active={hasVisibleBadge ? "true" : undefined}
        sx={{
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          width: iconSize,
          height: iconSize,
          ...(hasVisibleBadge
            ? {
                maskImage: cutoutMask,
                WebkitMaskImage: cutoutMask,
              }
            : {}),
        }}
      >
        {isShortcut ? (
          <ShortcutIcon sx={{ fontSize: iconSize, color: "text.secondary" }} />
        ) : (
          getFileIcon({ filename, isDirectory, size: iconSize })
        )}
      </Box>

      {visualState === "selected" && (
        <Box component="svg" aria-hidden="true" viewBox={BADGE_VIEW_BOX} data-selection-badge="selected" sx={badgePositionSx}>
          <circle cx="0" cy="0" r={SYMBOL_BADGE_RADIUS} fill={badgeColors.fill} />
          {renderSharedStatusGlyph("check", badgeColors.foreground)}
        </Box>
      )}

      {visualState === "unselected" && (
        <Box
          component="svg"
          aria-hidden="true"
          viewBox={BADGE_VIEW_BOX}
          className={FILE_SELECTION_UNSELECTED_BADGE_CLASS}
          data-selection-badge="unselected"
          sx={{
            ...badgePositionSx,
            color: "text.secondary",
          }}
        >
          <circle cx="0" cy="0" r={UNSELECTED_RING_RADIUS} fill="none" stroke="currentColor" strokeWidth={UNSELECTED_RING_STROKE_WIDTH} />
        </Box>
      )}

      {shouldRenderHoverRing && (
        <Box
          component="svg"
          aria-hidden="true"
          viewBox={BADGE_VIEW_BOX}
          className={FILE_SELECTION_HOVER_BADGE_CLASS}
          data-selection-badge="hover"
          sx={{
            ...badgePositionSx,
            display: "none",
            color: "text.primary",
          }}
        >
          <circle cx="0" cy="0" r={UNSELECTED_RING_RADIUS} fill="none" stroke="currentColor" strokeWidth={UNSELECTED_RING_STROKE_WIDTH} />
        </Box>
      )}
    </Box>
  );
}
