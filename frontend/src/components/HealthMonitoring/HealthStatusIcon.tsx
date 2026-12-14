import CheckCircleOutlinedIcon from "@mui/icons-material/CheckCircleOutlined";
import HelpOutlineOutlinedIcon from "@mui/icons-material/HelpOutlineOutlined";
import InfoOutlinedIcon from "@mui/icons-material/InfoOutlined";
import ReportGmailerrorredOutlinedIcon from "@mui/icons-material/ReportGmailerrorredOutlined";
import WarningAmberIcon from "@mui/icons-material/WarningAmber";
import { SvgIcon, type SvgIconProps } from "@mui/material";
import { useId } from "react";
import type { AggregateHealthSeverity, HealthSeverity } from "../../types";
import {
  INLINE_STATUS_VIEW_BOX,
  renderSharedStatusGlyph,
  renderSymbolBadgeCutoutMask,
  renderSymbolBadgeFill,
  type SharedStatusGlyphKind,
  SYMBOL_BADGE_CENTER_X,
  SYMBOL_BADGE_CENTER_Y,
  type SymbolBadgeSilhouette,
  TOOLBAR_CANVAS_ICON_SX,
  TOOLBAR_STATUS_VIEW_BOX,
  type ToolbarStatusIconVariant,
} from "../ToolbarStatusBadge";

interface HealthStatusIconProps extends SvgIconProps {
  status: AggregateHealthSeverity | HealthSeverity;
}

interface HealthMonitorIconProps extends HealthStatusIconProps {
  /** Render full 44×44 toolbar button canvas or tightly cropped inline icon. */
  variant?: ToolbarStatusIconVariant;
  /** High-contrast fill/stroke for glyphs inside the solid badge; omitted uses transparent knockout. */
  badgeForeground?: string;
}

const MONITOR_STROKE_WIDTH = 2;
const MONITOR_PULSE_STROKE_WIDTH = 1.75;

const STATUS_BADGES: Record<HealthSeverity, { shape: string; silhouette: SymbolBadgeSilhouette; glyph: SharedStatusGlyphKind }> = {
  ok: {
    shape: "circle",
    silhouette: "circle",
    glyph: "check",
  },
  warning: {
    shape: "triangle",
    silhouette: "triangle",
    glyph: "triangle-exclamation",
  },
  error: {
    shape: "octagon",
    silhouette: "octagon",
    glyph: "exclamation",
  },
  unknown: {
    shape: "question-circle",
    silhouette: "circle",
    glyph: "question",
  },
  informational: {
    shape: "info-circle",
    silhouette: "circle",
    glyph: "info",
  },
};

export function HealthStatusIcon({ status, ...svgProps }: HealthStatusIconProps) {
  const icons = {
    ok: CheckCircleOutlinedIcon,
    warning: WarningAmberIcon,
    error: ReportGmailerrorredOutlinedIcon,
    unknown: HelpOutlineOutlinedIcon,
    informational: InfoOutlinedIcon,
  };
  const Icon = icons[status];
  return <Icon {...svgProps} data-health-status={status} data-health-shape={STATUS_BADGES[status].shape} />;
}

/** Identifies the toolbar's health action without relying on its status badge alone. */
export function HealthMonitorIcon({ status, variant = "toolbar", badgeForeground, sx, ...svgProps }: HealthMonitorIconProps) {
  const id = useId();
  const isToolbar = variant === "toolbar";
  const badge = STATUS_BADGES[status];
  const usesTransparentKnockout = !badgeForeground;
  const cutoutMaskId = `${id}-monitor`;
  const knockoutMaskId = `${id}-badge`;

  return (
    <SvgIcon
      {...svgProps}
      viewBox={isToolbar ? TOOLBAR_STATUS_VIEW_BOX : INLINE_STATUS_VIEW_BOX}
      data-health-status={status}
      data-health-shape={badge.shape}
      data-health-symbol="monitor-pulse"
      sx={[isToolbar ? TOOLBAR_CANVAS_ICON_SX : {}, ...(Array.isArray(sx) ? sx : sx ? [sx] : [])]}
    >
      <defs>
        <mask id={cutoutMaskId} maskUnits="userSpaceOnUse" x="0" y="0" width="44" height="44">
          <rect width="44" height="44" fill="white" />
          {renderSymbolBadgeCutoutMask(badge.silhouette)}
        </mask>
        {usesTransparentKnockout && (
          <mask id={knockoutMaskId} maskUnits="userSpaceOnUse" x="0" y="0" width="44" height="44">
            <rect width="44" height="44" fill="white" />
            <g transform={`translate(${SYMBOL_BADGE_CENTER_X} ${SYMBOL_BADGE_CENTER_Y})`}>
              {renderSharedStatusGlyph(badge.glyph, "black")}
            </g>
          </mask>
        )}
      </defs>
      <g
        fill="none"
        stroke="currentColor"
        strokeWidth={MONITOR_STROKE_WIDTH}
        strokeLinecap="round"
        strokeLinejoin="round"
        mask={`url(#${cutoutMaskId})`}
      >
        <rect x="7.5" y="10" width="20.5" height="14" rx="2.4" />
        <path d="M10.6 17h2.9l1.8-3.9 2.5 7.4 1.9-3.5h4.9" strokeWidth={MONITOR_PULSE_STROKE_WIDTH} />
        <path d="M17.75 24v4M13.25 28h9" />
      </g>
      {usesTransparentKnockout ? (
        <g mask={`url(#${knockoutMaskId})`} fill="currentColor">
          {renderSymbolBadgeFill(badge.silhouette)}
        </g>
      ) : (
        <>
          <g fill="currentColor">{renderSymbolBadgeFill(badge.silhouette)}</g>
          <g transform={`translate(${SYMBOL_BADGE_CENTER_X} ${SYMBOL_BADGE_CENTER_Y})`}>
            {renderSharedStatusGlyph(badge.glyph, badgeForeground)}
          </g>
        </>
      )}
    </SvgIcon>
  );
}
