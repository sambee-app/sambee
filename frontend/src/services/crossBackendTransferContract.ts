import contract from "../../../shared/cross-backend-transfer/contract.json";

export type TransferErrorCategory =
  | "connection_failed"
  | "websocket_upgrade_blocked"
  | "protocol_error"
  | "destination_busy"
  | "auth_failed"
  | "permission_denied"
  | "source_read_failed"
  | "destination_write_failed";

export const TRANSFER_PHASES = {
  SOURCE_INFO: "source_info",
  AUTH_REFRESH: "auth_refresh",
  TICKET: "ticket",
  WS_CONNECT: "ws_connect",
  AWAIT_READY: "await_ready",
  SOURCE_DOWNLOAD: "source_download",
  STREAMING: "streaming",
  FINISH: "finish",
  REMOVE_SOURCE: "remove_source",
} as const;

export type TransferPhase = (typeof TRANSFER_PHASES)[keyof typeof TRANSFER_PHASES];

export const SOURCE_FINGERPRINT_HEADER = contract.headers.source_fingerprint;
export const MAX_BINARY_BLOCK_BYTES = contract.limits.max_binary_block_bytes;
export const MAX_CONTROL_MESSAGE_BYTES = contract.limits.max_control_message_bytes;
export const INACTIVITY_TIMEOUT_MS = contract.limits.inactivity_timeout_seconds * 1000;

// Client-side per-phase deadlines derived from full server paths plus network margin.
export const TRANSFER_METADATA_TIMEOUT_MS = 45_000;
export const TRANSFER_TICKET_TIMEOUT_MS = 15_000;
export const TRANSFER_WS_CONNECT_TIMEOUT_MS = 15_000;
export const TRANSFER_START_READY_TIMEOUT_MS = 65_000;
export const TRANSFER_SOURCE_HEADERS_TIMEOUT_MS = 70_000;
export const TRANSFER_SOURCE_BLOCK_DEADLINE_MS = 120_000;
export const TRANSFER_SOURCE_DEADLINE_MARGIN_MS = 15_000;
export const TRANSFER_VERIFIED_DELETE_TIMEOUT_MS = 195_000;
export const TRANSFER_CANCEL_LOG_THRESHOLD_MS = 2_000;

export const VERIFIED_DELETE_CONFIRMED_UNCHANGED_CODES: ReadonlySet<string> = new Set(contract.verified_delete.confirmed_unchanged_codes);
export const VERIFIED_DELETE_UNCERTAIN_CODES: ReadonlySet<string> = new Set(contract.verified_delete.uncertain_codes);

export function buildTransferWebSocketUrl(baseUrl: string, browseSegment: string, ticket: string): string {
  const path = `${baseUrl}/browse/${browseSegment}/transfer-ws/v1?ticket=${encodeURIComponent(ticket)}`;
  const originBase = typeof window !== "undefined" && window.location?.href ? window.location.href : "http://localhost";
  const resolved = new URL(path, originBase);
  resolved.protocol = resolved.protocol === "https:" ? "wss:" : "ws:";
  return resolved.toString();
}
