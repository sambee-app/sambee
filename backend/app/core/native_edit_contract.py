"""Constants and helpers for the versioned Companion native-edit contract."""

import hashlib
import os
import re
from enum import StrEnum
from typing import Final

from app.core import config

NATIVE_EDIT_CONTRACT_NUMBER: Final = 1
NATIVE_EDIT_CONTRACT_VERSION: Final = f"v{NATIVE_EDIT_CONTRACT_NUMBER}"
NATIVE_EDIT_TOKEN_CLAIM: Final = "native_edit"
NATIVE_EDIT_OPERATION_PURPOSE: Final = "native_edit_operation"
NATIVE_EDIT_OPERATION_CLASS: Final = "native_edit_operation"
NATIVE_EDIT_URI_PURPOSE: Final = "native_edit_bootstrap"
NATIVE_EDIT_URI_CLASS: Final = "native_edit_uri_bootstrap"
NATIVE_EDIT_MIN_COMPANION_VERSION: Final = "3.0.22"
NATIVE_EDIT_SERVER_PUBLICATION_SWITCH: Final = "SAMBEE_NATIVE_EDIT_PUBLICATIONS_ENABLED"

NATIVE_EDIT_DEVICE_HEADER: Final = "X-Sambee-Companion-Device-ID"
NATIVE_EDIT_PROTOCOL_HEADER: Final = "X-Sambee-Companion-Protocol"
NATIVE_EDIT_LOCK_CAPABILITY_HEADER: Final = "X-Sambee-Native-Edit-Lock-Capability"
NATIVE_EDIT_LEGACY_MANUAL_PROTOCOL: Final = "legacy-manual-v1"

NATIVE_EDIT_MAX_CONCURRENT_PUBLICATIONS: Final = 4
NATIVE_EDIT_MAX_PER_GRANT_PUBLICATIONS: Final = 1
NATIVE_EDIT_STREAM_CHUNK_BYTES: Final = 256 * 1024
NATIVE_EDIT_MAX_REQUEST_CHUNK_BYTES: Final = 1024 * 1024
NATIVE_EDIT_OPERATION_TOKEN_EXPIRE_MINUTES: Final = 15
NATIVE_EDIT_OPERATION_TOKEN_RENEW_AFTER_SECONDS: Final = 10 * 60
NATIVE_EDIT_URI_TOKEN_EXPIRE_SECONDS: Final = 300

_VERSION_PATTERN: Final = re.compile(r"^[vV]?(\d+)\.(\d+)\.(\d+)(?:(-[^+]*))?(?:\+.*)?$")
_SHA256_PATTERN: Final = re.compile(r"^[0-9a-f]{64}$")


class NativeEditPublicationMode(StrEnum):
    """Atomic publication behavior selected after remote reconciliation."""

    REPLACE = "replace"
    CREATE_IF_MISSING = "create_if_missing"
    SAVE_AS_COPY = "save_as_copy"


class NativeEditSaveState(StrEnum):
    """Durable state for one non-replayable save ID."""

    READY = "ready"
    STREAMING = "streaming"
    DISPATCHING = "dispatching"
    PUBLISHED = "published"
    FAILED = "failed"
    UNCERTAIN = "uncertain"


class NativeEditReceiptOutcome(StrEnum):
    """Conclusive backend outcome for one save ID."""

    PUBLISHED = "published"
    FAILED = "failed"


class NativeEditPublicationCertainty(StrEnum):
    """Whether the backend knows if a save reached SMB."""

    NOT_DISPATCHED = "not_dispatched"
    PUBLISHED = "confirmed_published"
    FAILED = "confirmed_failed"
    UNKNOWN = "unknown"


def native_edit_publications_enabled() -> bool:
    """Return the rollback switch state, treating unknown values as disabled."""

    configured = os.environ.get(NATIVE_EDIT_SERVER_PUBLICATION_SWITCH)
    if configured is None:
        return True
    return configured.strip().lower() in {"1", "true", "yes", "on"}


def native_edit_server_scope() -> str:
    """Return a stable, non-secret identifier for this Sambee server."""

    material = f"sambee-native-edit-server:{config.settings.secret_key}".encode()
    return hashlib.sha256(material).hexdigest()[:32]


def companion_supports_native_edit(version: str) -> bool:
    """Check whether a Companion release meets the minimum V1 native-edit version."""

    candidate = _VERSION_PATTERN.fullmatch(version.strip())
    minimum = _VERSION_PATTERN.fullmatch(NATIVE_EDIT_MIN_COMPANION_VERSION)
    if candidate is None or minimum is None:
        return False

    candidate_core = tuple(int(candidate.group(index)) for index in range(1, 4))
    minimum_core = tuple(int(minimum.group(index)) for index in range(1, 4))
    if candidate_core < minimum_core:
        return False
    if candidate_core == minimum_core and candidate.group(4) is not None:
        return False
    return True


def normalize_sha256(value: str) -> str:
    """Validate and normalize a lowercase SHA-256 hex digest."""

    normalized = value.strip().lower()
    if _SHA256_PATTERN.fullmatch(normalized) is None:
        raise ValueError("content_sha256 must be 64 lowercase hexadecimal characters")
    return normalized


def canonicalize_native_edit_target(path: str) -> str:
    """Return one stable share-relative representation for an SMB file target."""

    if path.startswith("\\\\"):
        raise ValueError("SMB paths must be relative to the configured share")
    if any(ord(character) < 32 for character in path):
        raise ValueError("SMB paths cannot contain control characters")
    segments = path.replace("\\", "/").strip("/").split("/")
    if any(segment in {".", ".."} for segment in segments):
        raise ValueError("SMB paths cannot contain traversal segments")
    canonical = "/".join(segment for segment in segments if segment)
    if not canonical:
        raise ValueError("A canonical file target is required")
    return canonical


def normalize_smb_destination_fields(
    *,
    host: str,
    port: int,
    share_name: str | None,
    path_prefix: str | None,
) -> tuple[str, int, str, str]:
    """Return the canonical SMB destination identity used to fence background work.

    Host and share names are normalized case-insensitively while path_prefix stays
    case-sensitive so case-sensitive Samba shares are not misclassified.
    """

    normalized_host = host.strip().rstrip(".").casefold()
    normalized_share = (share_name or "").strip().strip("/\\").casefold()
    raw_prefix = (path_prefix or "").replace("\\", "/")
    normalized_prefix = "/".join(segment for segment in raw_prefix.strip("/").split("/") if segment)
    return (normalized_host, port, normalized_share, normalized_prefix)


def token_digest(token: str) -> str:
    """Hash bearer material before durable storage or database lookup."""

    return hashlib.sha256(token.encode()).hexdigest()
