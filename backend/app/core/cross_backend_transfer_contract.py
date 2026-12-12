"""Shared contract constants, message validation, and source fingerprint helpers for cross-backend transfers."""

from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Final

from app.services.target_resolution import TargetResolutionPolicy

CONTRACT_PATHS: Final = tuple(
    Path(__file__).resolve().parents[level] / "shared" / "cross-backend-transfer" / "contract.json" for level in (3, 2)
)
CONTRACT_PATH: Final = next((path for path in CONTRACT_PATHS if path.is_file()), CONTRACT_PATHS[0])


def _load_contract() -> dict[str, Any]:
    document = json.loads(CONTRACT_PATH.read_text(encoding="utf-8"))
    if not isinstance(document, dict) or type(document.get("version")) is not int or document.get("version") != 1:
        raise ValueError("Cross-backend transfer contract version is unsupported. Restore the shared contract file.")
    limits = document.get("limits")
    required_limits = {
        "max_binary_block_bytes",
        "max_control_message_bytes",
        "ticket_ttl_seconds",
        "max_pending_tickets",
        "max_active_transfers_per_share",
        "inactivity_timeout_seconds",
        "max_queued_write_blocks",
        "max_safe_integer",
    }
    if (
        not isinstance(limits, dict)
        or set(limits) != required_limits
        or any(type(value) is not int or value < 1 for value in limits.values())
    ):
        raise ValueError("Cross-backend transfer contract limits are invalid. Restore the shared contract file.")
    return document


CONTRACT: Final[dict[str, Any]] = _load_contract()
LIMITS: Final[dict[str, int]] = CONTRACT["limits"]

CONTRACT_VERSION: Final[int] = 1
SOURCE_FINGERPRINT_HEADER: Final[str] = str(CONTRACT["headers"]["source_fingerprint"])
MAX_BINARY_BLOCK_BYTES: Final[int] = LIMITS["max_binary_block_bytes"]
MAX_CONTROL_MESSAGE_BYTES: Final[int] = LIMITS["max_control_message_bytes"]
TICKET_TTL_SECONDS: Final[int] = LIMITS["ticket_ttl_seconds"]
MAX_PENDING_TICKETS: Final[int] = LIMITS["max_pending_tickets"]
MAX_ACTIVE_TRANSFERS_PER_SHARE: Final[int] = LIMITS["max_active_transfers_per_share"]
INACTIVITY_TIMEOUT_SECONDS: Final[int] = LIMITS["inactivity_timeout_seconds"]
MAX_QUEUED_WRITE_BLOCKS: Final[int] = LIMITS["max_queued_write_blocks"]
MAX_SAFE_INTEGER: Final[int] = LIMITS["max_safe_integer"]

SOURCE_CHANGED_CODE: Final[str] = "source_changed"
NOT_A_FILE_CODE: Final[str] = "not_a_file"
MUTATION_UNCERTAIN_CODE: Final[str] = "mutation_uncertain"
INVALID_REQUEST_CODE: Final[str] = "invalid_request"
TRANSFER_CONCURRENCY_LIMIT_CODE: Final[str] = "transfer_concurrency_limit"

SMB_FINGERPRINT_PREFIX: Final[str] = "v1:smb:"
_START_ALLOWED_FIELDS: Final = frozenset({"type", "path", "expected_size", "source_modified_at", "target_resolution_policy"})
_FINISH_ALLOWED_FIELDS: Final = frozenset({"type", "bytes_sent"})
_CANCEL_ALLOWED_FIELDS: Final = frozenset({"type"})


class TransferProtocolError(ValueError):
    """Raised when a cross-backend transfer control or data message violates the wire contract."""


@dataclass(frozen=True)
class TransferStartMessage:
    path: str
    expected_size: int
    source_modified_at: datetime | None
    target_resolution_policy: TargetResolutionPolicy


@dataclass(frozen=True)
class TransferFinishMessage:
    bytes_sent: int


@dataclass(frozen=True)
class TransferCancelMessage:
    pass


def _parse_exact_non_negative_int(value: object, field_name: str) -> int:
    if type(value) is not int or value < 0:
        raise TransferProtocolError(f"Field '{field_name}' must be an exact non-negative integer")
    return value


def parse_strict_utc_timestamp(value: object) -> datetime | None:
    if value is None:
        return None
    if not isinstance(value, str) or not value:
        raise TransferProtocolError("Field 'source_modified_at' must be an RFC 3339 UTC string or null")
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as error:
        raise TransferProtocolError("Field 'source_modified_at' must be a valid RFC 3339 UTC timestamp") from error
    if parsed.tzinfo is None or parsed.utcoffset() != timedelta(0):
        raise TransferProtocolError("Field 'source_modified_at' must use UTC offset")
    return parsed


def decode_control_json(raw_text: str) -> dict[str, Any]:
    if len(raw_text.encode("utf-8")) > MAX_CONTROL_MESSAGE_BYTES:
        raise TransferProtocolError(f"Control message exceeds {MAX_CONTROL_MESSAGE_BYTES} bytes")
    try:
        payload = json.loads(raw_text)
    except json.JSONDecodeError as error:
        raise TransferProtocolError("Control message must be valid JSON") from error
    if not isinstance(payload, dict):
        raise TransferProtocolError("Control message must be a JSON object")
    return payload


def parse_start_message(raw_text: str) -> TransferStartMessage | TransferCancelMessage:
    payload = decode_control_json(raw_text)
    message_type = payload.get("type")
    if message_type == "cancel":
        if set(payload) - _CANCEL_ALLOWED_FIELDS:
            raise TransferProtocolError("Unexpected fields in cancel message")
        return TransferCancelMessage()
    if message_type != "start":
        raise TransferProtocolError("First transfer message must have type 'start'")
    if set(payload) - _START_ALLOWED_FIELDS:
        raise TransferProtocolError("Unexpected fields in start message")
    path = payload.get("path")
    if not isinstance(path, str) or not path.strip():
        raise TransferProtocolError("Field 'path' must be a nonempty string")
    expected_size = _parse_exact_non_negative_int(payload.get("expected_size"), "expected_size")
    source_modified_at = parse_strict_utc_timestamp(payload.get("source_modified_at"))
    raw_policy = payload.get("target_resolution_policy", TargetResolutionPolicy.ASK.value)
    if not isinstance(raw_policy, str):
        raise TransferProtocolError("Field 'target_resolution_policy' must be a string")
    try:
        policy = TargetResolutionPolicy(raw_policy)
    except ValueError as error:
        raise TransferProtocolError(f"Unsupported target_resolution_policy: {raw_policy}") from error
    return TransferStartMessage(
        path=path,
        expected_size=expected_size,
        source_modified_at=source_modified_at,
        target_resolution_policy=policy,
    )


def parse_streaming_control_message(raw_text: str) -> TransferFinishMessage | TransferCancelMessage:
    payload = decode_control_json(raw_text)
    message_type = payload.get("type")
    if message_type == "cancel":
        if set(payload) - _CANCEL_ALLOWED_FIELDS:
            raise TransferProtocolError("Unexpected fields in cancel message")
        return TransferCancelMessage()
    if message_type == "finish":
        if set(payload) - _FINISH_ALLOWED_FIELDS:
            raise TransferProtocolError("Unexpected fields in finish message")
        if "bytes_sent" not in payload:
            raise TransferProtocolError("Finish message requires 'bytes_sent'")
        return TransferFinishMessage(bytes_sent=_parse_exact_non_negative_int(payload["bytes_sent"], "bytes_sent"))
    raise TransferProtocolError(f"Unexpected control message type during transfer: {message_type!r}")


def format_smb_source_fingerprint(index_number: int, size: int, last_write_time: int) -> str:
    """Format a handle-derived SMB source fingerprint using exact integer metadata."""
    return f"{SMB_FINGERPRINT_PREFIX}{index_number}:{size}:{last_write_time}"


def parse_smb_source_fingerprint(value: str) -> tuple[int, int, int]:
    """Parse a strict handle-derived SMB source fingerprint or raise ValueError."""
    if not isinstance(value, str) or not value.startswith(SMB_FINGERPRINT_PREFIX):
        raise ValueError("Invalid SMB source fingerprint")
    remainder = value[len(SMB_FINGERPRINT_PREFIX) :]
    parts = remainder.split(":")
    if len(parts) != 3 or any(not part.isdigit() for part in parts):
        raise ValueError("Invalid SMB source fingerprint")
    return int(parts[0]), int(parts[1]), int(parts[2])
