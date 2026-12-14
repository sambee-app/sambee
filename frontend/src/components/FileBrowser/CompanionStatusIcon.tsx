import { keyframes, SvgIcon, type SvgIconProps } from "@mui/material";
import { useId } from "react";
import type { CompanionNativeEditDisplayStatus } from "../../hooks/useCompanionNativeEditStatus";

export type CompanionStatusIconVariant = "toolbar" | "inline";

interface CompanionStatusIconProps extends SvgIconProps {
  status: CompanionNativeEditDisplayStatus;
  /** Render full 44×44 toolbar button canvas or tightly cropped inline dialog icon. */
  variant?: CompanionStatusIconVariant;
  /** Localized pending sync count label (for example "1", "12", or "99+"). */
  countLabel?: string | null;
  /** Reserve only the cutout mask in the SVG when a non-ASCII localized count pill is rendered externally. */
  reserveExternalCountCutout?: boolean;
  /** High-contrast fill/stroke for glyphs and digits inside the solid badge; omitted uses transparent knockout. */
  badgeForeground?: string;
}

const TOOLBAR_VIEW_BOX = "0 0 44 44";
const INLINE_VIEW_BOX = "7 7 31.5 31.5";
export const TOOLBAR_ICON_CANVAS_SIZE_PX = 44;

const PLUG_CENTER = 19.5;
const PLUG_ROTATION_DEG = 45;
const PLUG_STROKE_WIDTH = 2;

const SYMBOL_BADGE_CENTER_X = 30;
const SYMBOL_BADGE_CENTER_Y = 29.5;
const SYMBOL_BADGE_RADIUS = 7.5;
const SYMBOL_BADGE_HALO_RADIUS = 9.5;
const SYMBOL_OCTAGON_SIZE = 15.2;
const SYMBOL_OCTAGON_CHAMFER = 4.3;
const SYMBOL_OCTAGON_HALO_SIZE = 19.2;
const SYMBOL_OCTAGON_HALO_CHAMFER = 5.4;

const COUNT_BADGE_HEIGHT = 15;
const COUNT_BADGE_RADIUS = 7.5;
const COUNT_BADGE_CUTOUT = 2;
const COUNT_BADGE_RIGHT_X = 37.5;
const COUNT_BADGE_CENTER_Y = 29;
const COUNT_OCTAGON_CHAMFER = 4;
const COUNT_OCTAGON_HALO_CHAMFER = 5.2;
const COUNT_WIDTH_SINGLE = 15;
const COUNT_WIDTH_DOUBLE = 20;
const COUNT_WIDTH_OVERFLOW = 26;
const MAX_VECTOR_COUNT_LENGTH = 4;

const DIGIT_GAP_STANDARD = 1.4;
const DIGIT_GAP_COMPACT = 1.25;
const DIGIT_SCALE_STANDARD = 0.92;
const DIGIT_SCALE_COMPACT = 0.84;
const DIGIT_STROKE_WIDTH = 1.55;
const STANDALONE_ONE_OPTICAL_X = -0.25;

const ORBITAL_CENTER = 22;
const ORBITAL_RADIUS = 19.5;
const ORBITAL_TRACK_STROKE_WIDTH = 1.5;
const ORBITAL_TRACK_OPACITY = 0.18;
const ORBITAL_ARC_STROKE_WIDTH = 2;
const ORBITAL_SPIN_DURATION = "1.3s";

const orbitalSpin = keyframes`
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
`;

interface VectorGlyph {
  width: number;
  path: string;
}

/**
 * Geometric monoline digits on a local y=[-3.6, +3.6] box with round caps/joins.
 * Eliminates OS font variance (such as Segoe UI's serifed tabular-nums "1").
 */
const VECTOR_DIGITS: Readonly<Record<string, VectorGlyph>> = {
  "0": { width: 4.8, path: "M2.4-3.6c1.4 0 2.2 1.35 2.2 3.6S3.8 3.6 2.4 3.6.2 2.25.2 0 1-3.6 2.4-3.6Z" },
  "1": { width: 2.8, path: "M.1-2.1 1.7-3.6V3.6" },
  "2": { width: 4.7, path: "M.4-2.1A1.9 1.75 0 0 1 2.3-3.6c1.1 0 1.9.7 1.9 1.65 0 .9-.5 1.5-1.4 2.25L.4 3.6h4.0" },
  "3": {
    width: 4.6,
    path: "M.5-2.4A1.9 1.5 0 0 1 2.3-3.6c1.1 0 1.8.6 1.8 1.55 0 .9-.6 1.55-1.7 1.75 1.2.2 1.9.9 1.9 1.85 0 1.15-.9 2.05-2.1 2.05A2 2 0 0 1 .4 2.35",
  },
  "4": { width: 4.9, path: "M3.6 3.6V-3.6L.3 1.25h4.3" },
  "5": {
    width: 4.6,
    path: "M4.0-3.6H.95L.65-.4a2 2 0 0 1 1.6-.7c1.2 0 2.05.9 2.05 2.25s-.9 2.45-2.15 2.45A2 2 0 0 1 .35 2.4",
  },
  "6": {
    width: 4.7,
    path: "M3.8-3.0A2.1 2.1 0 0 0 2.4-3.6C1-3.6.3-2.05.3.4c0 2.05.9 3.2 2.15 3.2 1.2 0 2.05-.9 2.05-2.15 0-1.25-.9-2.05-1.95-2.05-.9 0-1.65.5-2.15 1.25",
  },
  "7": { width: 4.5, path: "M.35-3.6h3.95L1.65 3.6" },
  "8": {
    width: 4.7,
    path: "M2.35-.25c1 0 1.65-.65 1.65-1.55S3.35-3.6 2.35-3.6.7-2.9.7-1.8s.65 1.55 1.65 1.55Zm0 0c-1.15 0-1.95.8-1.95 1.95s.85 1.9 1.95 1.9 1.95-.8 1.95-1.9-.8-1.95-1.95-1.95Z",
  },
  "9": {
    width: 4.7,
    path: "M.9 3.0c.4.4.9.6 1.45.6 1.4 0 2.15-1.55 2.15-4.0 0-2.05-.9-3.2-2.15-3.2C1.2-3.6.3-2.7.3-1.45S1.2.6 2.25.6c.9 0 1.65-.5 2.15-1.25",
  },
  "+": { width: 4.4, path: "M2.2-2.2v4.4M.1 0h4.2" },
};

const SYMBOL_SHAPES: Record<CompanionNativeEditDisplayStatus, string> = {
  ready: "circle",
  watching: "circle-eye",
  waiting: "circle-clock",
  syncing: "circle-sync",
  needs_attention: "octagon",
  not_paired: "ring-dash",
  checking: "circle-ellipsis",
  pairing_required: "circle-key",
  update_required: "circle-update",
  unreachable: "triangle",
  unavailable: "question-circle",
};

/** Return whether every character in a localized count string has a precision vector glyph. */
export function canRenderVectorCount(label: string): boolean {
  if (label.length === 0 || label.length > MAX_VECTOR_COUNT_LENGTH) return false;
  for (const ch of label) {
    if (!Object.hasOwn(VECTOR_DIGITS, ch)) return false;
  }
  return true;
}

function buildOctagonPath(cx: number, cy: number, width: number, height: number, chamfer: number): string {
  const x0 = cx - width / 2;
  const x1 = cx + width / 2;
  const y0 = cy - height / 2;
  const y1 = cy + height / 2;
  return `M${x0 + chamfer} ${y0} H${x1 - chamfer} L${x1} ${y0 + chamfer} V${y1 - chamfer} L${x1 - chamfer} ${y1} H${x0 + chamfer} L${x0} ${y1 - chamfer} V${y0 + chamfer} Z`;
}

function getCountBadgeMetrics(label: string) {
  const charCount = [...label].length;
  const width = charCount <= 1 ? COUNT_WIDTH_SINGLE : charCount === 2 ? COUNT_WIDTH_DOUBLE : COUNT_WIDTH_OVERFLOW;
  const cx = COUNT_BADGE_RIGHT_X - width / 2;
  const cy = COUNT_BADGE_CENTER_Y;
  const scale = charCount >= 3 ? DIGIT_SCALE_COMPACT : DIGIT_SCALE_STANDARD;
  const gap = charCount >= 3 ? DIGIT_GAP_COMPACT : DIGIT_GAP_STANDARD;
  return { width, cx, cy, scale, gap };
}

function layoutVectorDigits(label: string, gap: number): Array<{ key: string; x: number; path: string }> {
  const chars = [...label];
  let totalWidth = 0;
  for (let i = 0; i < chars.length; i++) {
    const glyph = VECTOR_DIGITS[chars[i]!];
    if (glyph) {
      totalWidth += glyph.width + (i > 0 ? gap : 0);
    }
  }
  const opticalX = label === "1" ? STANDALONE_ONE_OPTICAL_X : 0;
  let cursorX = -totalWidth / 2 + opticalX;
  const laidOut: Array<{ key: string; x: number; path: string }> = [];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    const glyph = VECTOR_DIGITS[ch];
    if (!glyph) continue;
    laidOut.push({ key: `${i}-${ch}`, x: cursorX, path: glyph.path });
    cursorX += glyph.width + gap;
  }
  return laidOut;
}

function renderSymbolGlyph(status: CompanionNativeEditDisplayStatus, paint: string) {
  switch (status) {
    case "ready":
      return (
        <path d="M-3.1.2l2.1 2.2 4.1-4.5" fill="none" stroke={paint} strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" />
      );
    case "watching":
      return (
        <>
          <path
            d="M-4.3 0C-3.1-2.3-1.6-3.1 0-3.1S3.1-2.3 4.3 0C3.1 2.3 1.6 3.1 0 3.1S-3.1 2.3-4.3 0Z"
            fill="none"
            stroke={paint}
            strokeWidth="1.45"
            strokeLinejoin="round"
          />
          <circle cx="0" cy="0" r="1.3" fill={paint} />
        </>
      );
    case "waiting":
      return <path d="M0-3.4V.3l2.6 1.7" fill="none" stroke={paint} strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />;
    case "syncing":
      return (
        <g fill="none" stroke={paint} strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round">
          <path d="M-3.4-.9A3.6 3.6 0 0 1 2.9-2.1M3.4.9A3.6 3.6 0 0 1-2.9 2.1" />
          <path d="M3.1-3.9v2.1H1M-3.1 3.9V1.8h2.1" />
        </g>
      );
    case "needs_attention":
      return (
        <>
          <path d="M0-3.7v4.3" stroke={paint} strokeWidth="1.95" strokeLinecap="round" />
          <circle cx="0" cy="3.1" r="1.1" fill={paint} />
        </>
      );
    case "not_paired":
      return <path d="M-2.7 0h5.4" stroke={paint} strokeWidth="1.75" strokeLinecap="round" />;
    case "checking":
      return (
        <g fill={paint}>
          <circle cx="-3.3" cy="0" r="1.1" />
          <circle cx="0" cy="0" r="1.1" />
          <circle cx="3.3" cy="0" r="1.1" />
        </g>
      );
    case "pairing_required":
      return (
        <g fill="none" stroke={paint} strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="-2.1" cy="0" r="2.1" />
          <path d="M.1 0h4.4M2.8 0v2.1M4.4 0v1.5" />
        </g>
      );
    case "update_required":
      return (
        <path
          d="M0 3.4V-3.1M-2.9-.4 0-3.3 2.9-.4"
          fill="none"
          stroke={paint}
          strokeWidth="1.85"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      );
    case "unreachable":
      return (
        <g transform="translate(0 1)">
          <path d="M0-3.4v3.4" stroke={paint} strokeWidth="1.8" strokeLinecap="round" />
          <circle cx="0" cy="2.6" r="1" fill={paint} />
        </g>
      );
    case "unavailable":
      return (
        <>
          <path d="M-2-2a2.1 2.1 0 0 1 4.1.2c0 1.4-2.1 1.4-2.1 2.9" fill="none" stroke={paint} strokeWidth="1.75" strokeLinecap="round" />
          <circle cx="0" cy="3.4" r="1.05" fill={paint} />
        </>
      );
  }
}

export function CompanionStatusIcon({
  status,
  variant = "inline",
  countLabel = null,
  reserveExternalCountCutout = false,
  badgeForeground,
  sx,
  ...svgProps
}: CompanionStatusIconProps) {
  const id = useId();
  const isToolbar = variant === "toolbar";
  const hasVectorCount = Boolean(countLabel && canRenderVectorCount(countLabel));
  const hasAnyCount = hasVectorCount || reserveExternalCountCutout;
  const isAttentionOctagon = status === "needs_attention";
  const showOrbitalArc = isToolbar && status === "syncing";

  const shapeAttribute = hasAnyCount ? (isAttentionOctagon ? "octagon-pill" : "count-pill") : SYMBOL_SHAPES[status];

  const countMetrics = hasAnyCount ? getCountBadgeMetrics(countLabel ?? "0") : null;
  const vectorDigits = hasVectorCount && countLabel && countMetrics ? layoutVectorDigits(countLabel, countMetrics.gap) : [];

  const renderCutoutMaskShape = () => {
    if (countMetrics) {
      const { width, cx, cy } = countMetrics;
      if (isAttentionOctagon) {
        return (
          <path
            d={buildOctagonPath(
              cx,
              cy,
              width + COUNT_BADGE_CUTOUT * 2,
              COUNT_BADGE_HEIGHT + COUNT_BADGE_CUTOUT * 2,
              COUNT_OCTAGON_HALO_CHAMFER
            )}
            fill="black"
          />
        );
      }
      return (
        <rect
          x={cx - width / 2 - COUNT_BADGE_CUTOUT}
          y={cy - COUNT_BADGE_HEIGHT / 2 - COUNT_BADGE_CUTOUT}
          width={width + COUNT_BADGE_CUTOUT * 2}
          height={COUNT_BADGE_HEIGHT + COUNT_BADGE_CUTOUT * 2}
          rx={COUNT_BADGE_RADIUS + COUNT_BADGE_CUTOUT}
          fill="black"
        />
      );
    }

    if (isAttentionOctagon) {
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

    if (status === "unreachable") {
      return (
        <path
          d={`M${SYMBOL_BADGE_CENTER_X} ${SYMBOL_BADGE_CENTER_Y - 10.2} L${SYMBOL_BADGE_CENTER_X + 10.4} ${SYMBOL_BADGE_CENTER_Y + 8.2} H${SYMBOL_BADGE_CENTER_X - 10.4} Z`}
          stroke="black"
          strokeWidth="3"
          strokeLinejoin="round"
          fill="black"
        />
      );
    }

    return <circle cx={SYMBOL_BADGE_CENTER_X} cy={SYMBOL_BADGE_CENTER_Y} r={SYMBOL_BADGE_HALO_RADIUS} fill="black" />;
  };

  const renderSolidBadgeFill = () => {
    if (hasVectorCount && countMetrics) {
      const { width, cx, cy } = countMetrics;
      if (isAttentionOctagon) {
        return <path d={buildOctagonPath(cx, cy, width, COUNT_BADGE_HEIGHT, COUNT_OCTAGON_CHAMFER)} fill="currentColor" />;
      }
      return (
        <rect
          x={cx - width / 2}
          y={cy - COUNT_BADGE_HEIGHT / 2}
          width={width}
          height={COUNT_BADGE_HEIGHT}
          rx={COUNT_BADGE_RADIUS}
          fill="currentColor"
        />
      );
    }

    if (isAttentionOctagon) {
      return (
        <path
          d={buildOctagonPath(
            SYMBOL_BADGE_CENTER_X,
            SYMBOL_BADGE_CENTER_Y,
            SYMBOL_OCTAGON_SIZE,
            SYMBOL_OCTAGON_SIZE,
            SYMBOL_OCTAGON_CHAMFER
          )}
          fill="currentColor"
        />
      );
    }

    if (status === "unreachable") {
      return (
        <path
          d={`M${SYMBOL_BADGE_CENTER_X} ${SYMBOL_BADGE_CENTER_Y - 7.5} L${SYMBOL_BADGE_CENTER_X + 8} ${SYMBOL_BADGE_CENTER_Y + 6.6} H${SYMBOL_BADGE_CENTER_X - 8} Z`}
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinejoin="round"
          fill="currentColor"
        />
      );
    }

    return <circle cx={SYMBOL_BADGE_CENTER_X} cy={SYMBOL_BADGE_CENTER_Y} r={SYMBOL_BADGE_RADIUS} fill="currentColor" />;
  };

  const usesTransparentKnockout = !badgeForeground && status !== "not_paired" && !reserveExternalCountCutout;
  const cutoutMaskId = `${id}-cutout`;
  const knockoutMaskId = `${id}-knockout`;

  return (
    <SvgIcon
      {...svgProps}
      viewBox={isToolbar ? TOOLBAR_VIEW_BOX : INLINE_VIEW_BOX}
      data-companion-status={status}
      data-companion-shape={shapeAttribute}
      data-companion-symbol="plug"
      data-companion-count={hasVectorCount && countLabel ? countLabel : undefined}
      data-companion-syncing-arc={showOrbitalArc ? "true" : undefined}
      sx={[
        isToolbar
          ? {
              width: TOOLBAR_ICON_CANVAS_SIZE_PX,
              height: TOOLBAR_ICON_CANVAS_SIZE_PX,
              fontSize: TOOLBAR_ICON_CANVAS_SIZE_PX,
              overflow: "visible",
              "& .sambee-companion-orbital-arc": {
                transformOrigin: "0px 0px",
                animation: `${orbitalSpin} ${ORBITAL_SPIN_DURATION} linear infinite`,
                "@media (prefers-reduced-motion: reduce)": {
                  animation: "none",
                },
              },
            }
          : {},
        ...(Array.isArray(sx) ? sx : sx ? [sx] : []),
      ]}
    >
      <defs>
        <mask id={cutoutMaskId} maskUnits="userSpaceOnUse" x="0" y="0" width="44" height="44">
          <rect x="0" y="0" width="44" height="44" fill="white" />
          {renderCutoutMaskShape()}
        </mask>
        {usesTransparentKnockout && (
          <mask id={knockoutMaskId} maskUnits="userSpaceOnUse" x="0" y="0" width="44" height="44">
            <rect x="0" y="0" width="44" height="44" fill="white" />
            {hasVectorCount && countMetrics ? (
              <g
                transform={`translate(${countMetrics.cx} ${countMetrics.cy}) scale(${countMetrics.scale})`}
                fill="none"
                stroke="black"
                strokeWidth={DIGIT_STROKE_WIDTH}
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                {vectorDigits.map((digit) => (
                  <g key={digit.key} transform={`translate(${digit.x} 0)`}>
                    <path d={digit.path} />
                  </g>
                ))}
              </g>
            ) : (
              <g transform={`translate(${SYMBOL_BADGE_CENTER_X} ${SYMBOL_BADGE_CENTER_Y})`}>{renderSymbolGlyph(status, "black")}</g>
            )}
          </mask>
        )}
      </defs>

      <g mask={`url(#${cutoutMaskId})`}>
        {showOrbitalArc && (
          <g fill="none" stroke="currentColor" strokeLinecap="round">
            <circle
              cx={ORBITAL_CENTER}
              cy={ORBITAL_CENTER}
              r={ORBITAL_RADIUS}
              strokeWidth={ORBITAL_TRACK_STROKE_WIDTH}
              strokeOpacity={ORBITAL_TRACK_OPACITY}
            />
            <g transform={`translate(${ORBITAL_CENTER} ${ORBITAL_CENTER})`}>
              <g className="sambee-companion-orbital-arc">
                <path
                  d={`M0 ${-ORBITAL_RADIUS}A${ORBITAL_RADIUS} ${ORBITAL_RADIUS} 0 0 1 ${ORBITAL_RADIUS} 0`}
                  strokeWidth={ORBITAL_ARC_STROKE_WIDTH}
                />
              </g>
            </g>
          </g>
        )}
        <g
          transform={`translate(${PLUG_CENTER} ${PLUG_CENTER}) rotate(${PLUG_ROTATION_DEG})`}
          fill="none"
          stroke="currentColor"
          strokeWidth={PLUG_STROKE_WIDTH}
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M-3.1-9.2v4.4M3.1-9.2v4.4" />
          <path d="M-5.6-4.8h11.2" />
          <path d="M-4.6-4.8v3.6a4.6 4.6 0 0 0 9.2 0v-3.6" />
          <path d="M0 3.4v5.8" />
        </g>
      </g>

      {!reserveExternalCountCutout &&
        (status === "not_paired" && !hasVectorCount ? (
          <g transform={`translate(${SYMBOL_BADGE_CENTER_X} ${SYMBOL_BADGE_CENTER_Y})`}>
            <circle cx="0" cy="0" r="6.6" fill="none" stroke="currentColor" strokeWidth="1.7" />
            {renderSymbolGlyph(status, "currentColor")}
          </g>
        ) : usesTransparentKnockout ? (
          <g mask={`url(#${knockoutMaskId})`}>{renderSolidBadgeFill()}</g>
        ) : (
          <>
            {renderSolidBadgeFill()}
            {hasVectorCount && countMetrics ? (
              <g
                transform={`translate(${countMetrics.cx} ${countMetrics.cy}) scale(${countMetrics.scale})`}
                fill="none"
                stroke={badgeForeground}
                strokeWidth={DIGIT_STROKE_WIDTH}
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                {vectorDigits.map((digit) => (
                  <g key={digit.key} transform={`translate(${digit.x} 0)`}>
                    <path d={digit.path} />
                  </g>
                ))}
              </g>
            ) : (
              <g transform={`translate(${SYMBOL_BADGE_CENTER_X} ${SYMBOL_BADGE_CENTER_Y})`}>
                {renderSymbolGlyph(status, badgeForeground!)}
              </g>
            )}
          </>
        ))}
    </SvgIcon>
  );
}
