import { SvgIcon, type SvgIconProps } from "@mui/material";
import { useId } from "react";
import type { CompanionNativeEditDisplayStatus } from "../../hooks/useCompanionNativeEditStatus";

interface CompanionStatusIconProps extends SvgIconProps {
  status: CompanionNativeEditDisplayStatus;
}

const VIEW_BOX = "-0.5 -0.5 28 28";

const BADGES: Record<CompanionNativeEditDisplayStatus, { shape: string; outline: string; mark: string }> = {
  needs_attention: {
    shape: "octagon",
    outline: "M-2.2-5.2h4.4l3 3v4.4l-3 3h-4.4l-3-3v-4.4Z",
    mark: "M0-2.4V.8M0 2.7v.1",
  },
  update_required: {
    shape: "triangle",
    outline: "m0-5.3 5.7 10H-5.7Z",
    mark: "M0-2.4V.8M0 2.7v.1",
  },
  waiting: {
    shape: "circle-clock",
    outline: "M0-4.8a4.8 4.8 0 1 0 0 9.6 4.8 4.8 0 1 0 0-9.6",
    mark: "M0-2.5v2.8l2 1.3",
  },
  syncing: {
    shape: "circle-sync",
    outline: "M0-4.8a4.8 4.8 0 1 0 0 9.6 4.8 4.8 0 1 0 0-9.6",
    mark: "M-2.3-.7A2.7 2.7 0 0 1 2.2-1.8M2.3.8A2.7 2.7 0 0 1-2.2 1.8M2.2-3.4v1.7H.5M-2.2 3.4V1.7H-.5",
  },
  watching: {
    shape: "circle-eye",
    outline: "M0-4.8a4.8 4.8 0 1 0 0 9.6 4.8 4.8 0 1 0 0-9.6",
    mark: "M-3 0s1.1-2 3-2 3 2 3 2-1.1 2-3 2-3-2-3-2Zm3 0h.1",
  },
  ready: {
    shape: "circle",
    outline: "M0-4.8a4.8 4.8 0 1 0 0 9.6 4.8 4.8 0 1 0 0-9.6",
    mark: "m-2.5 0 1.6 1.7L2.7-2",
  },
  not_paired: {
    shape: "question-circle",
    outline: "M0-4.8a4.8 4.8 0 1 0 0 9.6 4.8 4.8 0 1 0 0-9.6",
    mark: "M-1.6-1.7a1.6 1.6 0 0 1 3.2 0c0 1.3-1.6 1-1.6 2.7M0 2.5v.1",
  },
  unreachable: {
    shape: "question-circle",
    outline: "M0-4.8a4.8 4.8 0 1 0 0 9.6 4.8 4.8 0 1 0 0-9.6",
    mark: "M-1.6-1.7a1.6 1.6 0 0 1 3.2 0c0 1.3-1.6 1-1.6 2.7M0 2.5v.1",
  },
  pairing_required: {
    shape: "info-circle",
    outline: "M0-4.8a4.8 4.8 0 1 0 0 9.6 4.8 4.8 0 1 0 0-9.6",
    mark: "M0-2.5v.1M0-.3v3",
  },
  checking: {
    shape: "question-circle",
    outline: "M0-4.8a4.8 4.8 0 1 0 0 9.6 4.8 4.8 0 1 0 0-9.6",
    mark: "M-1.6-1.7a1.6 1.6 0 0 1 3.2 0c0 1.3-1.6 1-1.6 2.7M0 2.5v.1",
  },
  unavailable: {
    shape: "question-circle",
    outline: "M0-4.8a4.8 4.8 0 1 0 0 9.6 4.8 4.8 0 1 0 0-9.6",
    mark: "M-1.6-1.7a1.6 1.6 0 0 1 3.2 0c0 1.3-1.6 1-1.6 2.7M0 2.5v.1",
  },
};

export function CompanionStatusIcon({ status, ...svgProps }: CompanionStatusIconProps) {
  const id = useId();
  const badge = BADGES[status];
  return (
    <SvgIcon
      {...svgProps}
      viewBox={VIEW_BOX}
      data-companion-status={status}
      data-companion-shape={badge.shape}
      data-companion-symbol="desktop-sync"
    >
      <defs>
        <mask id={`${id}-desktop`} maskUnits="userSpaceOnUse" x="0" y="0" width="28" height="28">
          <rect width="28" height="28" fill="white" />
          <circle cx="21" cy="20" r="6.3" fill="black" />
        </mask>
        <mask id={`${id}-badge`} maskUnits="userSpaceOnUse" x="-7" y="-7" width="14" height="14">
          <rect x="-7" y="-7" width="14" height="14" fill="white" />
          <path d={badge.mark} fill="none" stroke="black" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
        </mask>
      </defs>
      <g fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" mask={`url(#${id}-desktop)`}>
        <rect x="2" y="3" width="19" height="14" rx="2" />
        <path d="M7.2 9.3a5 5 0 0 1 8.2-1.8M15.4 5.9v3h-3M15.8 12.1a5 5 0 0 1-8.2 1.8M7.6 15.5v-3h3M11.5 17v4M7 21h9" />
      </g>
      <g transform="translate(21 20)" mask={`url(#${id}-badge)`} fill="currentColor">
        <path d={badge.outline} />
      </g>
    </SvgIcon>
  );
}
