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

export const SOURCE_FINGERPRINT_HEADER = contract.headers.source_fingerprint;
export const MAX_BINARY_BLOCK_BYTES = contract.limits.max_binary_block_bytes;
export const MAX_CONTROL_MESSAGE_BYTES = contract.limits.max_control_message_bytes;
export const INACTIVITY_TIMEOUT_MS = contract.limits.inactivity_timeout_seconds * 1000;

export const VERIFIED_DELETE_CONFIRMED_UNCHANGED_CODES: ReadonlySet<string> = new Set(contract.verified_delete.confirmed_unchanged_codes);
export const VERIFIED_DELETE_UNCERTAIN_CODES: ReadonlySet<string> = new Set(contract.verified_delete.uncertain_codes);

export function buildTransferWebSocketUrl(baseUrl: string, browseSegment: string, ticket: string): string {
  const path = `${baseUrl}/browse/${browseSegment}/transfer-ws/v1?ticket=${encodeURIComponent(ticket)}`;
  const originBase = typeof window !== "undefined" && window.location?.href ? window.location.href : "http://localhost";
  const resolved = new URL(path, originBase);
  resolved.protocol = resolved.protocol === "https:" ? "wss:" : "ws:";
  return resolved.toString();
}
