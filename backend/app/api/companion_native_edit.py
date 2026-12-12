"""Versioned automatic SMB native-edit contract for Sambee Companion."""

import asyncio
import hashlib
import hmac
import json
import sqlite3
import uuid
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import PurePosixPath
from secrets import token_urlsafe
from time import monotonic
from typing import Any, Literal, NoReturn
from weakref import WeakValueDictionary

from fastapi import APIRouter, Depends, Header, HTTPException, Request, status
from fastapi.responses import StreamingResponse
from joserfc.errors import ExpiredTokenError, JoseError
from pydantic import StrictBool, field_validator, model_validator
from smbprotocol.exceptions import SMBOSError, SMBResponseException
from smbprotocol.header import NtStatus
from sqlalchemy import delete, update
from sqlalchemy.exc import IntegrityError
from sqlmodel import Session, SQLModel, col, select
from sqlmodel._compat import SQLModelConfig
from starlette.requests import ClientDisconnect

from app.api._smb_helpers import (
    build_smb_backend,
    disconnect_backend_safely,
    file_target_http_error,
    prepare_file_streamer,
)
from app.core.logging import get_logger, set_user
from app.core.native_edit_contract import (
    NATIVE_EDIT_CONTRACT_NUMBER,
    NATIVE_EDIT_CONTRACT_VERSION,
    NATIVE_EDIT_DEVICE_HEADER,
    NATIVE_EDIT_LOCK_CAPABILITY_HEADER,
    NATIVE_EDIT_MAX_CONCURRENT_PUBLICATIONS,
    NATIVE_EDIT_MAX_PER_GRANT_PUBLICATIONS,
    NATIVE_EDIT_MIN_COMPANION_VERSION,
    NATIVE_EDIT_OPERATION_CLASS,
    NATIVE_EDIT_OPERATION_PURPOSE,
    NATIVE_EDIT_OPERATION_TOKEN_EXPIRE_MINUTES,
    NATIVE_EDIT_OPERATION_TOKEN_RENEW_AFTER_SECONDS,
    NATIVE_EDIT_STREAM_CHUNK_BYTES,
    NATIVE_EDIT_TOKEN_CLAIM,
    NATIVE_EDIT_URI_CLASS,
    NATIVE_EDIT_URI_PURPOSE,
    NATIVE_EDIT_URI_TOKEN_EXPIRE_SECONDS,
    NativeEditPublicationCertainty,
    NativeEditPublicationMode,
    NativeEditReceiptOutcome,
    NativeEditSaveState,
    canonicalize_native_edit_target,
    companion_supports_native_edit,
    native_edit_publications_enabled,
    native_edit_server_scope,
    normalize_sha256,
    normalize_smb_destination_fields,
    token_digest,
)
from app.core.security import (
    create_access_token,
    decode_access_token,
    get_current_user_with_auth_check,
    is_user_expired,
    oauth2_scheme,
)
from app.db.database import get_session
from app.models.companion_uri_token_jti import CompanionUriTokenJti
from app.models.connection import Connection
from app.models.edit_lock import HEARTBEAT_INTERVAL_SECONDS, HEARTBEAT_TIMEOUT_SECONDS, EditLock
from app.models.file import FileType
from app.models.native_edit import NativeEditGrant, NativeEditPublicationReceipt, NativeEditSaveIntent
from app.models.user import User
from app.services.connection_access import (
    get_accessible_connection_or_404,
    get_effective_connection_access,
    require_connection_write_access,
)
from app.services.lock_manager import remove_expired_file_locks
from app.storage.smb import SMBBackend
from app.storage.smb_errors import (
    SMBConnectionRetired,
    SMBMutationUncertain,
    SMBNativeEditPublicationRejected,
    SMBNativeEditPublicationUnsupported,
    SMBNativeEditTargetUnverified,
    SMBOperationTimeout,
)
from app.utils.content_disposition import build_content_disposition

router = APIRouter()
logger = get_logger(__name__)

NATIVE_EDIT_PLATFORM = "windows"
NATIVE_EDIT_GRANT_TOKEN_PREFIX = "sng1"
NO_EDIT_LOCK = uuid.UUID(int=0)
SAVE_AS_COPY_OPERATION_ID = "save-as-copy"
CANCELLED_UNSTARTED_OPERATION_ID = "cancelled-before-intent"

_publication_slots = asyncio.Semaphore(NATIVE_EDIT_MAX_CONCURRENT_PUBLICATIONS)
_grant_transfer_guards: WeakValueDictionary[uuid.UUID, asyncio.Semaphore] = WeakValueDictionary()


class NativeEditPayload(SQLModel):
    """Strict V1 wire model; unknown automatic-edit fields are rejected."""

    model_config = SQLModelConfig(extra="forbid")


class NativeEditCapabilityRequest(NativeEditPayload):
    contract_version: str | int
    companion_version: str
    platform: str
    connection_id: uuid.UUID
    path: str


class NativeEditContractResponse(NativeEditPayload):
    """Global authenticated capability probe for the V1 automatic-edit API."""

    contract_version: str
    supported: bool
    new_publications_enabled: bool
    minimum_companion_version: str
    receipt_lookup_enabled: bool


class NativeEditBootstrapResponse(NativeEditPayload):
    contract_version: str
    uri_token: str
    expires_in: int
    destination_revision: int
    canonical_target: str


class NativeEditGrantExchangeRequest(NativeEditPayload):
    uri_token: str
    device_id: str
    contract_version: int | None = None
    companion_version: str | None = None
    platform: str | None = None
    replace_unavailable_grant: StrictBool = False
    attach_only: StrictBool = False
    expected_grant_id: uuid.UUID | None = None

    @field_validator("device_id")
    @classmethod
    def validate_device_id(cls, value: str) -> str:
        normalized = value.strip()
        if not 8 <= len(normalized) <= 128 or any(ord(character) < 32 for character in normalized):
            raise ValueError("device_id must contain 8 to 128 printable characters")
        return normalized

    @model_validator(mode="after")
    def validate_attach_only(self) -> "NativeEditGrantExchangeRequest":
        if self.attach_only:
            if self.expected_grant_id is None:
                raise ValueError("expected_grant_id is required when attach_only is true")
            if self.replace_unavailable_grant:
                raise ValueError("replace_unavailable_grant cannot be true when attach_only is true")
        return self


class NativeEditGrantResponse(NativeEditPayload):
    contract_version: str
    account_id: uuid.UUID
    grant_id: uuid.UUID
    grant_token: str | None
    attached: bool
    device_id: str
    server_scope: str
    connection_id: uuid.UUID
    destination_revision: int
    canonical_target: str
    expires_in: int | None = None
    max_companion_concurrent_publications: int = NATIVE_EDIT_MAX_PER_GRANT_PUBLICATIONS


class NativeEditLockRequest(NativeEditPayload):
    destination_revision: int


class NativeEditRemoteContent(NativeEditPayload):
    state: Literal["present", "missing", "missing_parent"]
    sha256: str | None = None
    size: int | None = None
    parent_exists: bool


class NativeEditLockResponse(NativeEditPayload):
    contract_version: str
    lock_id: uuid.UUID
    lock_capability: str
    operation_id: str
    operation_token: str
    operation_expires_in: int
    renew_after_seconds: int
    destination_revision: int
    canonical_target: str
    remote_content: NativeEditRemoteContent
    created_at: datetime


class NativeEditLockControlRequest(NativeEditPayload):
    lock_capability: str


class NativeEditHeartbeatResponse(NativeEditPayload):
    ok: bool
    lock_expires_in: int
    operation_expires_in: int


class NativeEditReleaseResponse(NativeEditPayload):
    released: bool


class NativeEditPublicationContent(NativeEditPayload):
    content_sha256: str
    content_size: int
    publication_mode: NativeEditPublicationMode

    @field_validator("content_sha256")
    @classmethod
    def normalize_digest(cls, value: str) -> str:
        return normalize_sha256(value)

    @field_validator("content_size")
    @classmethod
    def validate_content_size(cls, value: int) -> int:
        if value < 0:
            raise ValueError("content_size cannot be negative")
        return value


class NativeEditSaveIntentRequest(NativeEditPublicationContent):
    save_id: uuid.UUID
    destination_revision: int
    baseline_sha256: str | None = None
    remote_sha256: str | None = None

    @field_validator("baseline_sha256", "remote_sha256")
    @classmethod
    def normalize_optional_digest(cls, value: str | None) -> str | None:
        return normalize_sha256(value) if value is not None else None


class NativeEditDestination(NativeEditPayload):
    connection_id: uuid.UUID
    destination_revision: int
    server_scope: str
    host: str
    port: int
    share: str
    path_prefix: str
    canonical_target: str
    publication_path: str


class NativeEditSaveIntentResponse(NativeEditPayload):
    contract_version: str
    save_id: uuid.UUID
    state: NativeEditSaveState
    publication_certainty: NativeEditPublicationCertainty
    destination: NativeEditDestination
    content_sha256: str
    content_size: int
    created_at: datetime
    updated_at: datetime
    reused: bool = False


class NativeEditPublicationResponse(NativeEditSaveIntentResponse):
    completed_at: datetime | None = None
    failure_code: str | None = None
    failure_message: str | None = None
    failure_retryable: bool = False
    receipt_available: bool = False


class NativeEditErrorDetail(NativeEditPayload):
    code: str
    message: str
    recoverable: bool = False
    mutation_uncertain: bool = False


def _grant_exchange_response(
    grant: NativeEditGrant,
    *,
    grant_token: str | None,
    attached: bool,
) -> NativeEditGrantResponse:
    """Project a persisted grant into the additive V1 exchange response."""

    return NativeEditGrantResponse(
        contract_version=NATIVE_EDIT_CONTRACT_VERSION,
        account_id=grant.user_id,
        grant_id=grant.id,
        grant_token=grant_token,
        attached=attached,
        device_id=grant.device_id,
        server_scope=grant.server_scope,
        connection_id=grant.connection_id,
        destination_revision=grant.destination_revision,
        canonical_target=grant.target_path,
        expires_in=None,
    )


@dataclass(frozen=True)
class NativeEditGrantContext:
    grant: NativeEditGrant
    user: User


@dataclass(frozen=True)
class NativeEditOperationContext:
    grant: NativeEditGrant
    user: User
    connection_id: uuid.UUID
    target_path: str
    lock_id: uuid.UUID
    operation_id: str


class NativeEditBodyError(ValueError):
    """Confirmed pre-dispatch upload validation failure."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


class _SMBReconciliationChangedError(OSError):
    """Raised when the SMB file size changes while calculating its reconciliation digest."""


class _EditLockVanishedError(RuntimeError):
    """Raised when an acquired edit lock disappears during reconciliation."""


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _as_utc(value: datetime) -> datetime:
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)


def _expiration_datetime(value: Any) -> datetime:
    """Decode a JWT expiration claim with a useful validation boundary."""

    if isinstance(value, datetime):
        return _as_utc(value)
    if isinstance(value, (int, float)):
        return datetime.fromtimestamp(value, timezone.utc)
    raise ValueError("JWT expiration claim is invalid")


def _canonical_target(path: str) -> str:
    try:
        canonical = canonicalize_native_edit_target(path)
    except ValueError as error:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=NativeEditErrorDetail(code="invalid_target", message=str(error)).model_dump(),
        ) from error
    return canonical


def _destination_fields(connection: Connection) -> tuple[str, int, str, str]:
    return normalize_smb_destination_fields(
        host=connection.host,
        port=connection.port,
        share_name=connection.share_name,
        path_prefix=connection.path_prefix,
    )


def _grant_destination_fields(grant: NativeEditGrant) -> tuple[str, int, str, str]:
    return normalize_smb_destination_fields(
        host=grant.destination_host,
        port=grant.destination_port,
        share_name=grant.destination_share,
        path_prefix=grant.destination_path_prefix,
    )


def _raise_native_edit_error(
    *,
    status_code: int,
    code: str,
    message: str,
    recoverable: bool = False,
    mutation_uncertain: bool = False,
) -> NoReturn:
    raise HTTPException(
        status_code=status_code,
        detail=NativeEditErrorDetail(
            code=code,
            message=message,
            recoverable=recoverable,
            mutation_uncertain=mutation_uncertain,
        ).model_dump(),
    )


async def _resolve_verified_smb_target(backend: SMBBackend, path: str) -> str:
    try:
        return await backend.resolve_native_edit_target(path)
    except SMBNativeEditTargetUnverified as error:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=NativeEditErrorDetail(
                code="smb_target_unverified",
                message="Sambee could not verify the file's SMB name. Use the Sambee viewer or check the SMB connection.",
            ).model_dump(),
        ) from error


async def resolve_native_edit_bootstrap_target(
    connection: Connection,
    user: User,
    requested_path: str,
    session: Session,
) -> str:
    """Resolve the target before a token can establish a grant or lock identity."""
    path = _canonical_target(requested_path)
    backend = build_smb_backend(connection, backend_factory=SMBBackend)
    try:
        await backend.connect()
        return await _resolve_verified_smb_target(backend, path)
    except (FileNotFoundError, ConnectionError, TimeoutError, SMBConnectionRetired) as error:
        # A retained copy can reopen or need reauthorization while the original is unavailable.
        # This cannot establish a new spelling or attach to a different target.
        existing = session.exec(
            select(NativeEditGrant.id)
            .where(NativeEditGrant.server_scope == native_edit_server_scope())
            .where(NativeEditGrant.user_id == user.id)
            .where(NativeEditGrant.connection_id == connection.id)
            .where(NativeEditGrant.destination_revision == connection.destination_revision)
            .where(NativeEditGrant.target_path == path)
            .limit(1)
        ).first()
        if existing is not None:
            return path
        raise file_target_http_error(error) from error
    except (OSError, SMBResponseException) as error:
        raise file_target_http_error(error) from error
    finally:
        await disconnect_backend_safely(backend, logger=logger, context="native-edit target resolution")


async def _require_canonical_smb_target(backend: SMBBackend, path: str) -> None:
    if await _resolve_verified_smb_target(backend, path) != path:
        _raise_native_edit_error(
            status_code=status.HTTP_409_CONFLICT,
            code="target_identity_changed",
            message="The verified SMB name no longer matches this edit. Recover the local copy, then reopen the file from Sambee.",
        )


def _require_supported_native_edit(
    *,
    contract_version: str | int,
    companion_version: str,
    platform: str,
    path: str,
    connection: Connection,
    current_user: User,
) -> str:
    canonical_target = _canonical_target(path)

    if str(contract_version).removeprefix("v") != str(NATIVE_EDIT_CONTRACT_NUMBER):
        _raise_native_edit_error(
            status_code=status.HTTP_426_UPGRADE_REQUIRED,
            code="contract_version_unsupported",
            message=f"Sambee requires native-edit contract {NATIVE_EDIT_CONTRACT_VERSION}",
        )
    if platform.casefold() != NATIVE_EDIT_PLATFORM:
        _raise_native_edit_error(
            status_code=status.HTTP_426_UPGRADE_REQUIRED,
            code="platform_unsupported",
            message="Automatic native SMB editing is supported only on Windows",
        )
    if not companion_supports_native_edit(companion_version):
        _raise_native_edit_error(
            status_code=status.HTTP_426_UPGRADE_REQUIRED,
            code="companion_version_unsupported",
            message=f"Companion {NATIVE_EDIT_MIN_COMPANION_VERSION} or newer in the V1 contract line is required",
        )
    if connection.type.casefold() != "smb" or not connection.share_name:
        _raise_native_edit_error(
            status_code=status.HTTP_426_UPGRADE_REQUIRED,
            code="connection_unsupported",
            message="The selected connection does not support SMB native-edit publication",
        )
    if not get_effective_connection_access(current_user, connection).allows_write:
        _raise_native_edit_error(
            status_code=status.HTTP_426_UPGRADE_REQUIRED,
            code="write_access_unavailable",
            message="The selected connection does not grant write access",
        )
    if not native_edit_publications_enabled():
        _raise_native_edit_error(
            status_code=status.HTTP_426_UPGRADE_REQUIRED,
            code="new_publications_disabled",
            message="Automatic native-edit publication is temporarily disabled by the server",
        )
    return canonical_target


def create_native_edit_bootstrap_token(
    *,
    user: User,
    connection: Connection,
    canonical_target: str,
    expires_in_seconds: int = NATIVE_EDIT_URI_TOKEN_EXPIRE_SECONDS,
    companion_version: str | None = None,
    platform: str | None = None,
) -> tuple[str, str]:
    """Mint one single-use V1 native-edit URI bootstrap token and return (token, jti)."""

    jti = uuid.uuid4().hex
    claims: dict[str, Any] = {
        "sub": user.username,
        "uid": str(user.id),
        "tv": user.token_version,
        "jti": jti,
        NATIVE_EDIT_TOKEN_CLAIM: True,
        "token_class": NATIVE_EDIT_URI_CLASS,
        "purpose": NATIVE_EDIT_URI_PURPOSE,
        "contract": NATIVE_EDIT_CONTRACT_VERSION,
        "conn_id": str(connection.id),
        "path": canonical_target,
        "destination_revision": connection.destination_revision,
        "server_scope": native_edit_server_scope(),
    }
    if companion_version is not None:
        claims["companion_version"] = companion_version
    if platform is not None:
        claims["platform"] = platform.casefold()
    token = create_access_token(
        data=claims,
        expires_delta=timedelta(seconds=expires_in_seconds),
    )
    return token, jti


def _get_active_native_lock(
    session: Session,
    *,
    connection_id: uuid.UUID,
    lock_id: uuid.UUID,
) -> EditLock | None:
    cutoff = _now() - timedelta(seconds=HEARTBEAT_TIMEOUT_SECONDS)
    return session.exec(
        select(EditLock)
        .where(EditLock.id == lock_id)
        .where(EditLock.connection_id == connection_id)
        .where(EditLock.last_heartbeat >= cutoff)
    ).first()


def _hash_lock_capability(capability: str) -> str:
    return f"sha256:{hashlib.sha256(capability.encode()).hexdigest()}"


def _lock_capability_matches(lock: EditLock, capability: str) -> bool:
    expected = lock.lock_capability
    if expected.startswith("sha256:"):
        supplied = _hash_lock_capability(capability)
        return hmac.compare_digest(expected, supplied)
    return hmac.compare_digest(expected, capability)


def _validate_active_lock(
    context: NativeEditOperationContext,
    lock_capability: str,
    session: Session,
) -> EditLock:
    lock = _get_active_native_lock(session, connection_id=context.connection_id, lock_id=context.lock_id)
    if lock is None:
        _raise_native_edit_error(
            status_code=status.HTTP_404_NOT_FOUND,
            code="lock_lost",
            message="The automatic edit lock is no longer active",
            recoverable=True,
        )
    session.refresh(lock)
    if (
        lock.grant_id != context.grant.id
        or lock.destination_revision != context.grant.destination_revision
        or lock.operation_id != context.operation_id
        or lock.file_path != context.target_path
        or lock.locked_by != context.user.username
    ):
        _raise_native_edit_error(
            status_code=status.HTTP_409_CONFLICT,
            code="lock_scope_mismatch",
            message="The active lock does not match this automatic edit session",
            recoverable=True,
        )
    if not _lock_capability_matches(lock, lock_capability):
        _raise_native_edit_error(
            status_code=status.HTTP_403_FORBIDDEN,
            code="capability_mismatch",
            message="The supplied lock capability is no longer valid",
        )
    return lock


def _require_current_destination(
    grant: NativeEditGrant,
    connection: Connection,
    current_user: User,
) -> None:
    if (
        connection.type.casefold() != "smb"
        or grant.platform.casefold() != NATIVE_EDIT_PLATFORM
        or not companion_supports_native_edit(grant.companion_version)
    ):
        _raise_native_edit_error(
            status_code=status.HTTP_426_UPGRADE_REQUIRED,
            code="capability_mismatch",
            message="The saved automatic-edit grant is no longer supported by this server and Companion contract",
        )
    if connection.destination_revision != grant.destination_revision or _destination_fields(connection) != _grant_destination_fields(grant):
        _raise_native_edit_error(
            status_code=status.HTTP_409_CONFLICT,
            code="destination_revision_mismatch",
            message="The connection destination changed. The retained local edit remains bound to its original destination.",
        )
    require_connection_write_access(current_user, connection, action="automatic_native_edit", path=grant.target_path)


def _authenticate_grant(
    grant_token: str,
    *,
    device_id: str,
    session: Session,
) -> NativeEditGrantContext:
    grant = session.exec(select(NativeEditGrant).where(NativeEditGrant.token_hash == token_digest(grant_token))).first()
    if grant is None:
        _raise_native_edit_error(
            status_code=status.HTTP_401_UNAUTHORIZED,
            code="grant_invalid",
            message="The background native-edit grant is revoked or invalid",
        )
    session.refresh(grant)
    if grant.revoked_at is not None:
        _raise_native_edit_error(
            status_code=status.HTTP_401_UNAUTHORIZED,
            code="grant_invalid",
            message="The background native-edit grant is revoked or invalid",
        )
    if not hmac.compare_digest(grant.device_id, device_id.strip()):
        _raise_native_edit_error(
            status_code=status.HTTP_403_FORBIDDEN,
            code="device_mismatch",
            message="The background grant does not belong to this Companion device",
        )
    if grant.server_scope != native_edit_server_scope():
        _raise_native_edit_error(
            status_code=status.HTTP_401_UNAUTHORIZED,
            code="server_scope_mismatch",
            message="The background grant belongs to another Sambee server",
        )

    user = session.get(User, grant.user_id)
    if user is None or not user.is_active or is_user_expired(user) or user.token_version != grant.user_token_version:
        _raise_native_edit_error(
            status_code=status.HTTP_401_UNAUTHORIZED,
            code="grant_revoked",
            message="The account authorization for this background grant is no longer active",
        )
    set_user(user.username)
    return NativeEditGrantContext(grant=grant, user=user)


def _create_operation_token(
    *,
    context: NativeEditGrantContext,
    lock: EditLock,
) -> str:
    return create_access_token(
        data={
            "sub": context.user.username,
            "uid": str(context.user.id),
            "tv": context.user.token_version,
            "jti": uuid.uuid4().hex,
            NATIVE_EDIT_TOKEN_CLAIM: True,
            "token_class": NATIVE_EDIT_OPERATION_CLASS,
            "purpose": NATIVE_EDIT_OPERATION_PURPOSE,
            "contract": NATIVE_EDIT_CONTRACT_VERSION,
            "server_scope": context.grant.server_scope,
            "grant_id": str(context.grant.id),
            "device_id": context.grant.device_id,
            "conn_id": str(context.grant.connection_id),
            "path": context.grant.target_path,
            "destination_revision": context.grant.destination_revision,
            "lock_id": str(lock.id),
            "op_id": lock.operation_id,
        },
        expires_delta=timedelta(minutes=NATIVE_EDIT_OPERATION_TOKEN_EXPIRE_MINUTES),
    )


def _authenticate_operation(
    operation_token: str,
    *,
    device_id: str,
    session: Session,
) -> NativeEditOperationContext:
    try:
        payload = decode_access_token(operation_token)
    except ExpiredTokenError:
        _raise_native_edit_error(
            status_code=status.HTTP_401_UNAUTHORIZED,
            code="operation_authorization_expired",
            message="Fresh lock authorization is required. The background grant can renew it without browser sign-in.",
            recoverable=True,
        )
    except JoseError:
        _raise_native_edit_error(
            status_code=status.HTTP_401_UNAUTHORIZED,
            code="operation_authorization_invalid",
            message="The native-edit operation authorization is invalid",
        )

    if (
        not payload.get(NATIVE_EDIT_TOKEN_CLAIM)
        or payload.get("purpose") != NATIVE_EDIT_OPERATION_PURPOSE
        or payload.get("contract") != NATIVE_EDIT_CONTRACT_VERSION
        or payload.get("server_scope") != native_edit_server_scope()
    ):
        _raise_native_edit_error(
            status_code=status.HTTP_401_UNAUTHORIZED,
            code="operation_authorization_invalid",
            message="The native-edit operation authorization is invalid",
        )

    try:
        grant_id = uuid.UUID(str(payload.get("grant_id")))
        connection_id = uuid.UUID(str(payload.get("conn_id")))
        lock_id = uuid.UUID(str(payload.get("lock_id")))
        operation_id = str(payload.get("op_id") or "")
        destination_revision = int(payload.get("destination_revision", 0))
        token_version = int(payload.get("tv", -1))
        user_id = uuid.UUID(str(payload.get("uid")))
    except (TypeError, ValueError):
        _raise_native_edit_error(
            status_code=status.HTTP_401_UNAUTHORIZED,
            code="operation_authorization_invalid",
            message="The native-edit operation authorization claims are invalid",
        )

    grant = session.get(NativeEditGrant, grant_id)
    if grant is None:
        _raise_native_edit_error(
            status_code=status.HTTP_401_UNAUTHORIZED,
            code="grant_revoked",
            message="The background native-edit grant was revoked",
        )
    session.refresh(grant)
    if grant.revoked_at is not None:
        _raise_native_edit_error(
            status_code=status.HTTP_401_UNAUTHORIZED,
            code="grant_revoked",
            message="The background native-edit grant was revoked",
        )
    if not hmac.compare_digest(grant.device_id, device_id.strip()) or payload.get("device_id") != grant.device_id:
        _raise_native_edit_error(
            status_code=status.HTTP_403_FORBIDDEN,
            code="device_mismatch",
            message="The operation authorization belongs to another Companion device",
        )
    if (
        grant.connection_id != connection_id
        or grant.destination_revision != destination_revision
        or grant.target_path != payload.get("path")
        or not operation_id
    ):
        _raise_native_edit_error(
            status_code=status.HTTP_403_FORBIDDEN,
            code="operation_scope_mismatch",
            message="The operation authorization does not match this automatic edit target",
        )

    user = session.get(User, grant.user_id)
    if user is not None:
        session.refresh(user)
    if (
        user is None
        or not user.is_active
        or is_user_expired(user)
        or user.token_version != grant.user_token_version
        or token_version != user.token_version
        or user_id != user.id
        or payload.get("sub") != user.username
    ):
        _raise_native_edit_error(
            status_code=status.HTTP_401_UNAUTHORIZED,
            code="grant_revoked",
            message="The account authorization for this background grant is no longer active",
        )
    set_user(user.username)
    return NativeEditOperationContext(
        grant=grant,
        user=user,
        connection_id=connection_id,
        target_path=grant.target_path,
        lock_id=lock_id,
        operation_id=operation_id,
    )


def _mark_native_edit_uri_used(
    session: Session,
    *,
    jti: str,
    expires_at: datetime,
    user: User,
    connection_id: uuid.UUID,
    path: str,
) -> bool:
    expired = session.exec(select(CompanionUriTokenJti).where(CompanionUriTokenJti.expires_at < _now())).all()
    for record in expired:
        session.delete(record)
    session.add(
        CompanionUriTokenJti(
            jti=jti,
            user_id=user.id,
            connection_id=connection_id,
            path=path,
            expires_at=expires_at,
        )
    )
    try:
        session.commit()
    except IntegrityError:
        session.rollback()
        return False
    return True


def _create_lock_authorization(
    *,
    context: NativeEditGrantContext,
    session: Session,
    existing_lock: EditLock | None = None,
) -> tuple[EditLock, str]:
    raw_capability = token_urlsafe(32)
    if existing_lock is None:
        lock = EditLock(
            file_path=context.grant.target_path,
            connection_id=context.grant.connection_id,
            locked_by=context.user.username,
            operation_id=uuid.uuid4().hex,
            grant_id=context.grant.id,
            destination_revision=context.grant.destination_revision,
            lock_capability=_hash_lock_capability(raw_capability),
        )
    else:
        lock = existing_lock
        lock.operation_id = uuid.uuid4().hex
        lock.grant_id = context.grant.id
        lock.destination_revision = context.grant.destination_revision
        lock.lock_capability = _hash_lock_capability(raw_capability)
        lock.last_heartbeat = _now()
    session.add(lock)
    session.commit()
    session.refresh(lock)
    return lock, raw_capability


async def _remote_reconciliation(
    connection: Connection,
    path: str,
    *,
    on_progress: Callable[[], None] | None = None,
) -> NativeEditRemoteContent:
    backend = build_smb_backend(connection, backend_factory=SMBBackend)
    last_progress = monotonic()
    try:
        await backend.connect()
        try:
            await _require_canonical_smb_target(backend, path)
            file_info = await backend.get_file_info(path)
        except FileNotFoundError:
            parent = PurePosixPath(path).parent.as_posix()
            parent = "" if parent == "." else parent
            try:
                parent_info = await backend.get_file_info(parent)
                parent_exists = parent_info.type == FileType.DIRECTORY
            except FileNotFoundError:
                parent_exists = False
            return NativeEditRemoteContent(
                state="missing" if parent_exists else "missing_parent",
                parent_exists=parent_exists,
            )
        if file_info.type != FileType.FILE:
            raise IsADirectoryError(path)
        digest = hashlib.sha256()
        size = 0
        async for chunk in backend.read_file(path):
            size += len(chunk)
            digest.update(chunk)
            if on_progress is not None and monotonic() - last_progress >= HEARTBEAT_INTERVAL_SECONDS:
                on_progress()
                last_progress = monotonic()
        if file_info.size is not None and size != file_info.size:
            raise _SMBReconciliationChangedError("The SMB file changed while Companion reconciliation calculated its digest")
        return NativeEditRemoteContent(
            state="present",
            sha256=digest.hexdigest(),
            size=size,
            parent_exists=True,
        )
    finally:
        await disconnect_backend_safely(
            backend,
            logger=logger,
            context=f"native-edit reconciliation for '{path}'",
        )


def _refresh_lock_heartbeat(session: Session, lock_id: uuid.UUID) -> None:
    """Keep an in-progress reconciliation lock alive and fail fast if it vanished."""

    result = session.connection().execute(
        update(EditLock).where(col(EditLock.id) == lock_id).values(last_heartbeat=_now())
    )
    session.commit()
    if result.rowcount != 1:
        raise _EditLockVanishedError("The automatic edit lock was removed during reconciliation")


def _store_remote_reconciliation(lock_id: uuid.UUID, remote: NativeEditRemoteContent, session: Session) -> EditLock:
    result = session.connection().execute(
        update(EditLock)
        .where(col(EditLock.id) == lock_id)
        .values(
            remote_content_state=remote.state,
            remote_content_sha256=remote.sha256,
            remote_content_size=remote.size,
        )
    )
    session.commit()
    if result.rowcount != 1:
        raise _EditLockVanishedError("The automatic edit lock was removed during reconciliation")
    session.expire_all()
    refreshed = session.get(EditLock, lock_id)
    if refreshed is None:
        raise _EditLockVanishedError("The automatic edit lock was removed during reconciliation")
    return refreshed


async def _choose_save_as_copy_destination(connection: Connection, target_path: str) -> str:
    target = PurePosixPath(target_path)
    parent_path = "" if target.parent == PurePosixPath(".") else target.parent.as_posix()
    stem, separator, extension = target.name.rpartition(".")
    if not separator or not stem:
        stem = target.name
        extension = ""
    suffix = f".{extension}" if extension else ""

    backend = build_smb_backend(connection, backend_factory=SMBBackend)
    try:
        await backend.connect()
        parent_info = await backend.get_file_info(parent_path)
        if parent_info.type != FileType.DIRECTORY:
            raise NotADirectoryError(parent_path)
        await backend.check_directory_add_file_access(parent_path)
        for collision_index in range(10_000):
            copy_label = "conflict copy" if collision_index == 0 else f"conflict copy {collision_index + 1}"
            candidate_name = f"{stem} ({copy_label}){suffix}"
            candidate = candidate_name if not parent_path else f"{parent_path}/{candidate_name}"
            if not await backend.file_exists(candidate):
                return candidate
    finally:
        await disconnect_backend_safely(
            backend,
            logger=logger,
            context=f"native-edit save-as-copy selection for '{target_path}'",
        )
    raise FileExistsError("No unused native-edit conflict-copy name is available")


def _request_fingerprint(
    body: NativeEditSaveIntentRequest,
    context: NativeEditOperationContext,
) -> str:
    payload: dict[str, Any] = body.model_dump(mode="json")
    payload.update(
        {
            "grant_id": str(context.grant.id),
            "user_id": str(context.user.id),
            "device_id": context.grant.device_id,
            "connection_id": str(context.connection_id),
            "destination_revision": context.grant.destination_revision,
            "target_path": context.target_path,
        }
    )
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()
    return hashlib.sha256(encoded).hexdigest()


def _destination_record(intent: NativeEditSaveIntent) -> NativeEditDestination:
    return NativeEditDestination(
        connection_id=intent.connection_id,
        destination_revision=intent.destination_revision,
        server_scope=intent.server_scope,
        host=intent.destination_host,
        port=intent.destination_port,
        share=intent.destination_share,
        path_prefix=intent.destination_path_prefix,
        canonical_target=intent.target_path,
        publication_path=intent.destination_path,
    )


def _publication_response(
    intent: NativeEditSaveIntent,
    receipt: NativeEditPublicationReceipt | None,
    *,
    reused: bool = False,
) -> NativeEditPublicationResponse:
    if receipt is not None and receipt.outcome == NativeEditReceiptOutcome.PUBLISHED:
        certainty = NativeEditPublicationCertainty.PUBLISHED
    elif receipt is not None:
        certainty = NativeEditPublicationCertainty.FAILED
    elif intent.state == NativeEditSaveState.READY:
        certainty = NativeEditPublicationCertainty.NOT_DISPATCHED
    else:
        certainty = NativeEditPublicationCertainty.UNKNOWN
    return NativeEditPublicationResponse(
        contract_version=NATIVE_EDIT_CONTRACT_VERSION,
        save_id=intent.save_id,
        state=intent.state,
        publication_certainty=certainty,
        destination=_destination_record(intent),
        content_sha256=intent.content_sha256,
        content_size=intent.content_size,
        created_at=intent.created_at,
        updated_at=intent.updated_at,
        completed_at=intent.completed_at,
        failure_code=intent.failure_code,
        failure_message=intent.failure_message,
        failure_retryable=intent.failure_retryable,
        receipt_available=receipt is not None,
        reused=reused,
    )


def _intent_belongs_to_grant_target(intent: NativeEditSaveIntent, grant: NativeEditGrant) -> bool:
    """Return whether a grant authorizes receipt access for the same target session."""

    return (
        intent.user_id == grant.user_id
        and intent.device_id == grant.device_id
        and intent.server_scope == grant.server_scope
        and intent.connection_id == grant.connection_id
        and intent.destination_revision == grant.destination_revision
        and intent.target_path == grant.target_path
    )


def _record_failure(
    session: Session,
    intent: NativeEditSaveIntent,
    *,
    code: str,
    message: str,
    retryable: bool,
) -> NativeEditPublicationReceipt:
    receipt = session.exec(select(NativeEditPublicationReceipt).where(NativeEditPublicationReceipt.save_id == intent.save_id)).first()
    if receipt is None:
        receipt = NativeEditPublicationReceipt(
            save_id=intent.save_id,
            grant_id=intent.grant_id,
            user_id=intent.user_id,
            server_scope=intent.server_scope,
            connection_id=intent.connection_id,
            outcome=NativeEditReceiptOutcome.FAILED,
            destination_host=intent.destination_host,
            destination_port=intent.destination_port,
            destination_share=intent.destination_share,
            destination_path_prefix=intent.destination_path_prefix,
            target_path=intent.target_path,
            destination_path=intent.destination_path,
            destination_revision=intent.destination_revision,
            content_sha256=intent.content_sha256,
            content_size=intent.content_size,
            failure_code=code,
            failure_message=message[:500],
        )
        session.add(receipt)
    now = _now()
    intent.state = NativeEditSaveState.FAILED
    intent.failure_code = code
    intent.failure_message = message[:500]
    intent.failure_retryable = retryable
    intent.completed_at = now
    intent.updated_at = now
    session.add(intent)
    session.commit()
    return receipt


def _record_uncertain(session: Session, intent: NativeEditSaveIntent, message: str) -> None:
    intent.state = NativeEditSaveState.UNCERTAIN
    intent.failure_code = "publication_result_unknown"
    intent.failure_message = message[:500]
    intent.failure_retryable = False
    intent.updated_at = _now()
    session.add(intent)
    session.commit()


def _record_publication(session: Session, intent: NativeEditSaveIntent) -> NativeEditPublicationReceipt:
    now = _now()
    receipt = session.exec(select(NativeEditPublicationReceipt).where(NativeEditPublicationReceipt.save_id == intent.save_id)).first()
    if receipt is None:
        receipt = NativeEditPublicationReceipt(
            save_id=intent.save_id,
            grant_id=intent.grant_id,
            user_id=intent.user_id,
            server_scope=intent.server_scope,
            connection_id=intent.connection_id,
            outcome=NativeEditReceiptOutcome.PUBLISHED,
            destination_host=intent.destination_host,
            destination_port=intent.destination_port,
            destination_share=intent.destination_share,
            destination_path_prefix=intent.destination_path_prefix,
            target_path=intent.target_path,
            destination_path=intent.destination_path,
            destination_revision=intent.destination_revision,
            content_sha256=intent.content_sha256,
            content_size=intent.content_size,
        )
        session.add(receipt)
    intent.state = NativeEditSaveState.PUBLISHED
    intent.failure_code = None
    intent.failure_message = None
    intent.failure_retryable = False
    intent.completed_at = now
    intent.updated_at = now
    session.add(intent)
    if intent.destination_path == intent.target_path:
        lock = session.get(EditLock, intent.lock_id)
        if lock is not None:
            lock.remote_content_state = "present"
            lock.remote_content_sha256 = intent.content_sha256
            lock.remote_content_size = intent.content_size
            session.add(lock)
    session.commit()
    session.refresh(intent)
    session.refresh(receipt)
    return receipt


def _require_intent_grant_scope(
    intent: NativeEditSaveIntent,
    context: NativeEditOperationContext,
) -> None:
    if (
        intent.grant_id != context.grant.id
        or intent.user_id != context.user.id
        or intent.device_id != context.grant.device_id
        or intent.connection_id != context.connection_id
        or intent.target_path != context.target_path
    ):
        _raise_native_edit_error(
            status_code=status.HTTP_403_FORBIDDEN,
            code="save_scope_mismatch",
            message="The save ID does not belong to this active lock and background grant",
        )


def _require_intent_scope(
    intent: NativeEditSaveIntent,
    context: NativeEditOperationContext,
) -> None:
    _require_intent_grant_scope(intent, context)
    if intent.lock_id != context.lock_id or intent.operation_id != context.operation_id:
        _raise_native_edit_error(
            status_code=status.HTTP_403_FORBIDDEN,
            code="save_scope_mismatch",
            message="The save ID does not belong to this active lock and background grant",
        )


def _validate_operation_prepublish_state(
    *,
    operation_token: str,
    device_id: str,
    lock_capability: str,
    intent: NativeEditSaveIntent,
    session: Session,
) -> tuple[NativeEditOperationContext, Connection, EditLock]:
    context = _authenticate_operation(operation_token, device_id=device_id, session=session)
    _require_intent_scope(intent, context)
    connection = get_accessible_connection_or_404(session, context.user, context.connection_id)
    session.refresh(connection)
    _require_current_destination(context.grant, connection, context.user)
    lock = _validate_active_lock(context, lock_capability, session)
    if lock.id != intent.lock_id:
        _raise_native_edit_error(
            status_code=status.HTTP_409_CONFLICT,
            code="lock_scope_mismatch",
            message="The durable save intent is not bound to the current edit lock",
        )
    if intent.publication_mode == NativeEditPublicationMode.REPLACE:
        if (
            lock.remote_content_state != "present"
            or intent.remote_sha256 != lock.remote_content_sha256
            or intent.baseline_sha256 != lock.remote_content_sha256
        ):
            _raise_native_edit_error(
                status_code=status.HTTP_409_CONFLICT,
                code="reconciliation_stale",
                message="The verified SMB content changed after this save intent was recorded",
            )
    elif intent.publication_mode == NativeEditPublicationMode.CREATE_IF_MISSING:
        if lock.remote_content_state != "missing":
            _raise_native_edit_error(
                status_code=status.HTTP_409_CONFLICT,
                code="missing_file_state_changed",
                message="The original file appeared after the create-only save intent was recorded",
            )
    if not native_edit_publications_enabled():
        _raise_native_edit_error(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            code="new_publications_disabled",
            message="Automatic native-edit publication is disabled; receipt and recovery remain available",
            recoverable=True,
        )
    return context, connection, lock


async def _probe_smb_publication_access(
    *,
    intent: NativeEditSaveIntent,
    backend: SMBBackend,
) -> None:
    parent_path = PurePosixPath(intent.destination_path).parent.as_posix()
    parent_path = "" if parent_path == "." else parent_path
    try:
        if intent.publication_mode != NativeEditPublicationMode.REPLACE:
            await backend.check_directory_add_file_access(parent_path)
            return
        try:
            await _require_canonical_smb_target(backend, intent.destination_path)
            await backend.check_write_access(intent.destination_path)
        except FileNotFoundError:
            # A continuous edit lock may restore a file deleted by another client.
            await backend.check_directory_add_file_access(parent_path)
    except (SMBOSError, SMBResponseException) as error:
        ntstatus = error.ntstatus if isinstance(error, SMBOSError) else error.status
        if ntstatus in {
            NtStatus.STATUS_SHARING_VIOLATION,
            NtStatus.STATUS_DELETE_PENDING,
            NtStatus.STATUS_INSUFFICIENT_RESOURCES,
        }:
            raise SMBNativeEditPublicationRejected(
                "The SMB file is temporarily busy or locked by another client; publication was not applied",
                code="smb_temporarily_busy",
                retryable=True,
                ntstatus=ntstatus,
            ) from error
        raise


async def _recheck_before_publish(
    *,
    operation_token: str,
    device_id: str,
    lock_capability: str,
    intent: NativeEditSaveIntent,
    session: Session,
    backend: SMBBackend,
) -> None:
    _validate_operation_prepublish_state(
        operation_token=operation_token,
        device_id=device_id,
        lock_capability=lock_capability,
        intent=intent,
        session=session,
    )
    await _probe_smb_publication_access(intent=intent, backend=backend)

    # Re-validate database state after the SMB probe so concurrent lock loss,
    # grant revocation, destination changes, or rollback stop dispatch.
    session.expire_all()
    session.refresh(intent)
    if intent.state != NativeEditSaveState.STREAMING:
        _raise_native_edit_error(
            status_code=status.HTTP_409_CONFLICT,
            code="save_state_changed",
            message="The durable save intent changed before publication",
        )
    context, _connection, _lock = _validate_operation_prepublish_state(
        operation_token=operation_token,
        device_id=device_id,
        lock_capability=lock_capability,
        intent=intent,
        session=session,
    )

    now = _now()
    context.grant.last_used_at = now
    intent.state = NativeEditSaveState.DISPATCHING
    intent.dispatch_started_at = now
    intent.updated_at = now
    session.add(context.grant)
    session.add(intent)
    session.commit()


async def _recheck_save_as_copy_before_publish(
    *,
    grant_token: str,
    device_id: str,
    intent: NativeEditSaveIntent,
    session: Session,
    backend: SMBBackend,
) -> None:
    def validate_db() -> NativeEditGrantContext:
        context = _authenticate_grant(grant_token, device_id=device_id, session=session)
        if not _intent_belongs_to_grant_target(intent, context.grant) or intent.grant_id != context.grant.id:
            _raise_native_edit_error(
                status_code=status.HTTP_403_FORBIDDEN,
                code="save_scope_mismatch",
                message="The save-as-copy intent does not belong to this background grant",
            )
        if intent.publication_mode != NativeEditPublicationMode.SAVE_AS_COPY:
            _raise_native_edit_error(
                status_code=status.HTTP_409_CONFLICT,
                code="save_mode_mismatch",
                message="The save intent is not a save-as-copy conflict publication",
            )
        connection = get_accessible_connection_or_404(session, context.user, context.grant.connection_id)
        session.refresh(connection)
        _require_current_destination(context.grant, connection, context.user)
        if not native_edit_publications_enabled():
            _raise_native_edit_error(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                code="new_publications_disabled",
                message="Automatic native-edit publication is disabled; receipt and recovery remain available",
                recoverable=True,
            )
        return context

    validate_db()
    await _probe_smb_publication_access(intent=intent, backend=backend)

    session.expire_all()
    session.refresh(intent)
    if intent.state != NativeEditSaveState.STREAMING:
        _raise_native_edit_error(
            status_code=status.HTTP_409_CONFLICT,
            code="save_state_changed",
            message="The durable save intent changed before publication",
        )
    context = validate_db()

    now = _now()
    context.grant.last_used_at = now
    intent.state = NativeEditSaveState.DISPATCHING
    intent.dispatch_started_at = now
    intent.updated_at = now
    session.add(context.grant)
    session.add(intent)
    session.commit()


@router.get("/contract", response_model=NativeEditContractResponse)
async def get_native_edit_contract(
    current_user: User = Depends(get_current_user_with_auth_check),
) -> NativeEditContractResponse:
    """Report global V1 support without requiring a connection or target."""

    set_user(current_user.username)
    return NativeEditContractResponse(
        contract_version=NATIVE_EDIT_CONTRACT_VERSION,
        supported=True,
        new_publications_enabled=native_edit_publications_enabled(),
        minimum_companion_version=NATIVE_EDIT_MIN_COMPANION_VERSION,
        receipt_lookup_enabled=True,
    )


@router.post("/bootstrap", response_model=NativeEditBootstrapResponse)
async def create_native_edit_bootstrap(
    body: NativeEditCapabilityRequest,
    current_user: User = Depends(get_current_user_with_auth_check),
    session: Session = Depends(get_session),
) -> NativeEditBootstrapResponse:
    """Issue a single-use V1 URI token for a supported automatic target."""

    connection = get_accessible_connection_or_404(session, current_user, body.connection_id)
    validated_target = _require_supported_native_edit(
        contract_version=body.contract_version,
        companion_version=body.companion_version,
        platform=body.platform,
        path=body.path,
        connection=connection,
        current_user=current_user,
    )
    canonical_target = await resolve_native_edit_bootstrap_target(connection, current_user, validated_target, session)
    token, _jti = create_native_edit_bootstrap_token(
        user=current_user,
        connection=connection,
        canonical_target=canonical_target,
        expires_in_seconds=NATIVE_EDIT_URI_TOKEN_EXPIRE_SECONDS,
        companion_version=body.companion_version,
        platform=body.platform,
    )
    return NativeEditBootstrapResponse(
        contract_version=NATIVE_EDIT_CONTRACT_VERSION,
        uri_token=token,
        expires_in=NATIVE_EDIT_URI_TOKEN_EXPIRE_SECONDS,
        destination_revision=connection.destination_revision,
        canonical_target=canonical_target,
    )


@router.post("/grants/exchange", response_model=NativeEditGrantResponse)
async def exchange_native_edit_grant(
    body: NativeEditGrantExchangeRequest,
    session: Session = Depends(get_session),
) -> NativeEditGrantResponse:
    """Exchange a single-use V1 URI token for a revocable background grant."""

    if body.contract_version not in {None, NATIVE_EDIT_CONTRACT_NUMBER}:
        _raise_native_edit_error(
            status_code=status.HTTP_426_UPGRADE_REQUIRED,
            code="contract_version_unsupported",
            message=f"Sambee requires native-edit contract version {NATIVE_EDIT_CONTRACT_NUMBER}",
        )
    try:
        payload = decode_access_token(body.uri_token)
    except JoseError:
        _raise_native_edit_error(
            status_code=status.HTTP_401_UNAUTHORIZED,
            code="bootstrap_invalid",
            message="The automatic native-edit bootstrap token is invalid or expired",
        )
    if (
        not payload.get(NATIVE_EDIT_TOKEN_CLAIM)
        or payload.get("token_class") != NATIVE_EDIT_URI_CLASS
        or payload.get("purpose") != NATIVE_EDIT_URI_PURPOSE
        or payload.get("contract") != NATIVE_EDIT_CONTRACT_VERSION
        or payload.get("server_scope") != native_edit_server_scope()
    ):
        _raise_native_edit_error(
            status_code=status.HTTP_401_UNAUTHORIZED,
            code="bootstrap_invalid",
            message="The automatic native-edit bootstrap token is invalid",
        )

    try:
        user_id = uuid.UUID(str(payload.get("uid")))
        connection_id = uuid.UUID(str(payload.get("conn_id")))
        destination_revision = int(payload.get("destination_revision", 0))
        target_path = _canonical_target(str(payload.get("path") or ""))
        jti = str(payload.get("jti") or "")
        token_expires_at = _expiration_datetime(payload.get("exp"))
    except (TypeError, ValueError):
        _raise_native_edit_error(
            status_code=status.HTTP_401_UNAUTHORIZED,
            code="bootstrap_invalid",
            message="The automatic native-edit bootstrap claims are invalid",
        )
    if not jti:
        _raise_native_edit_error(
            status_code=status.HTTP_401_UNAUTHORIZED,
            code="bootstrap_invalid",
            message="The automatic native-edit bootstrap token is missing its replay identifier",
        )

    user = session.get(User, user_id)
    if user is None or not user.is_active or is_user_expired(user) or int(payload.get("tv", -1)) != user.token_version:
        _raise_native_edit_error(
            status_code=status.HTTP_401_UNAUTHORIZED,
            code="grant_revoked",
            message="The account authorization for the automatic native-edit request is no longer active",
        )
    connection = get_accessible_connection_or_404(session, user, connection_id)
    companion_version = str(body.companion_version or payload.get("companion_version") or "")
    platform = str(body.platform or payload.get("platform") or "")
    _require_supported_native_edit(
        contract_version=str(payload.get("contract") or ""),
        companion_version=companion_version,
        platform=platform,
        path=target_path,
        connection=connection,
        current_user=user,
    )
    if connection.destination_revision != destination_revision:
        _raise_native_edit_error(
            status_code=status.HTTP_409_CONFLICT,
            code="destination_revision_mismatch",
            message="The connection destination changed before Companion exchanged the native-edit token",
        )

    host, port, share, prefix = _destination_fields(connection)
    server_scope = native_edit_server_scope()

    def load_active_grants() -> list[NativeEditGrant]:
        return list(
            session.exec(
                select(NativeEditGrant)
                .where(NativeEditGrant.server_scope == server_scope)
                .where(NativeEditGrant.user_id == user.id)
                .where(NativeEditGrant.device_id == body.device_id)
                .where(NativeEditGrant.connection_id == connection.id)
                .where(NativeEditGrant.destination_revision == connection.destination_revision)
                .where(NativeEditGrant.target_path == target_path)
                .where(col(NativeEditGrant.revoked_at).is_(None))
            ).all()
        )

    if body.attach_only:
        already_used = session.exec(select(CompanionUriTokenJti.jti).where(CompanionUriTokenJti.jti == jti)).first()
        if already_used is not None:
            _raise_native_edit_error(
                status_code=status.HTTP_409_CONFLICT,
                code="bootstrap_replayed",
                message="The automatic native-edit bootstrap token was already used",
            )
        existing_grants = load_active_grants()
        if len(existing_grants) != 1:
            _raise_native_edit_error(
                status_code=status.HTTP_409_CONFLICT,
                code="grant_replacement_required",
                message="The local background grant must be replaced before reopening this target.",
            )
        existing_grant = existing_grants[0]
        if (
            existing_grant.id != body.expected_grant_id
            or _grant_destination_fields(existing_grant) != (host, port, share, prefix)
            or existing_grant.user_token_version != user.token_version
            or existing_grant.platform.casefold() != NATIVE_EDIT_PLATFORM
            or not companion_supports_native_edit(existing_grant.companion_version)
        ):
            _raise_native_edit_error(
                status_code=status.HTTP_409_CONFLICT,
                code="grant_replacement_required",
                message="The local background grant must be replaced before reopening this target.",
            )
        if not _mark_native_edit_uri_used(
            session,
            jti=jti,
            expires_at=token_expires_at,
            user=user,
            connection_id=connection_id,
            path=target_path,
        ):
            _raise_native_edit_error(
                status_code=status.HTTP_409_CONFLICT,
                code="bootstrap_replayed",
                message="The automatic native-edit bootstrap token was already used",
            )
        session.refresh(existing_grant)
        return _grant_exchange_response(existing_grant, grant_token=None, attached=True)

    if not _mark_native_edit_uri_used(
        session,
        jti=jti,
        expires_at=token_expires_at,
        user=user,
        connection_id=connection_id,
        path=target_path,
    ):
        _raise_native_edit_error(
            status_code=status.HTTP_409_CONFLICT,
            code="bootstrap_replayed",
            message="The automatic native-edit bootstrap token was already used",
        )

    existing_grants = load_active_grants()
    if len(existing_grants) > 1:
        _raise_native_edit_error(
            status_code=status.HTTP_409_CONFLICT,
            code="active_grant_ambiguous",
            message="More than one active native-edit grant exists for this exact target. Resolve the grant state before reopening.",
        )

    def build_new_grant() -> tuple[str, NativeEditGrant]:
        raw_token = f"{NATIVE_EDIT_GRANT_TOKEN_PREFIX}.{uuid.uuid4().hex}.{token_urlsafe(40)}"
        new_grant = NativeEditGrant(
            token_hash=token_digest(raw_token),
            server_scope=server_scope,
            user_id=user.id,
            user_token_version=user.token_version,
            device_id=body.device_id,
            companion_version=companion_version,
            platform=platform,
            connection_id=connection.id,
            destination_revision=connection.destination_revision,
            destination_host=host,
            destination_port=port,
            destination_share=share,
            destination_path_prefix=prefix,
            target_path=target_path,
        )
        return raw_token, new_grant

    if existing_grants:
        existing_grant = existing_grants[0]
        if _grant_destination_fields(existing_grant) != (
            host,
            port,
            share,
            prefix,
        ):
            _raise_native_edit_error(
                status_code=status.HTTP_409_CONFLICT,
                code="active_grant_destination_mismatch",
                message="The existing background grant does not match the verified connection destination",
            )

        if not body.replace_unavailable_grant and existing_grant.user_token_version == user.token_version:
            existing_grant.companion_version = companion_version
            existing_grant.platform = platform
            existing_grant.last_used_at = _now()
            session.add(existing_grant)
            session.commit()
            session.refresh(existing_grant)
            return _grant_exchange_response(existing_grant, grant_token=None, attached=True)

        existing_grant.revoked_at = _now()
        existing_grant.revocation_reason = (
            "account_token_version_changed"
            if existing_grant.user_token_version != user.token_version
            else "replaced_unavailable_grant"
        )
        existing_grant.last_used_at = _now()
        session.add(existing_grant)
        session.flush()
        raw_token, grant = build_new_grant()
        session.add(grant)
        try:
            session.commit()
        except IntegrityError:
            session.rollback()
            _raise_native_edit_error(
                status_code=status.HTTP_409_CONFLICT,
                code="grant_replacement_conflict",
                message="The active grant changed during replacement. Recheck native-edit status and retry recovery.",
            )
        session.refresh(grant)
        return _grant_exchange_response(grant, grant_token=raw_token, attached=False)

    raw_token, grant = build_new_grant()
    session.add(grant)
    try:
        session.commit()
    except IntegrityError:
        session.rollback()
        if body.replace_unavailable_grant:
            _raise_native_edit_error(
                status_code=status.HTTP_409_CONFLICT,
                code="grant_replacement_conflict",
                message="An active grant appeared during replacement. Recheck native-edit status and retry recovery.",
            )
        attached_grant = session.exec(
            select(NativeEditGrant)
            .where(NativeEditGrant.server_scope == server_scope)
            .where(NativeEditGrant.user_id == user.id)
            .where(NativeEditGrant.device_id == body.device_id)
            .where(NativeEditGrant.connection_id == connection.id)
            .where(NativeEditGrant.destination_revision == connection.destination_revision)
            .where(NativeEditGrant.target_path == target_path)
            .where(col(NativeEditGrant.revoked_at).is_(None))
        ).one_or_none()
        if attached_grant is None:
            raise
        if attached_grant.user_token_version != user.token_version:
            _raise_native_edit_error(
                status_code=status.HTTP_409_CONFLICT,
                code="grant_replacement_conflict",
                message="The active grant was revoked by an account security change. Retry to issue a fresh grant.",
            )
        attached_grant.last_used_at = _now()
        session.add(attached_grant)
        session.commit()
        return _grant_exchange_response(attached_grant, grant_token=None, attached=True)
    session.refresh(grant)
    return _grant_exchange_response(grant, grant_token=raw_token, attached=False)


@router.post("/grants/revoke", response_model=dict[str, str])
async def revoke_current_native_edit_grant(
    grant_token: str = Depends(oauth2_scheme),
    device_id: str = Header(..., alias=NATIVE_EDIT_DEVICE_HEADER),
    session: Session = Depends(get_session),
) -> dict[str, str]:
    """Revoke the authenticated target grant and delete any active locks bound to it."""

    context = _authenticate_grant(grant_token, device_id=device_id, session=session)
    context.grant.revoked_at = _now()
    context.grant.revocation_reason = "revoked_by_companion"
    session.add(context.grant)
    for lock in session.exec(select(EditLock).where(EditLock.grant_id == context.grant.id)).all():
        session.delete(lock)
    session.commit()
    return {"status": "revoked"}


async def _acquire_native_lock(
    *,
    grant_token: str,
    device_id: str,
    body: NativeEditLockRequest,
    session: Session,
) -> tuple[NativeEditLockResponse, EditLock]:
    context = _authenticate_grant(grant_token, device_id=device_id, session=session)
    if body.destination_revision != context.grant.destination_revision:
        _raise_native_edit_error(
            status_code=status.HTTP_409_CONFLICT,
            code="destination_revision_mismatch",
            message="The Companion destination revision no longer matches this background grant",
        )
    connection = get_accessible_connection_or_404(session, context.user, context.grant.connection_id)
    _require_current_destination(context.grant, connection, context.user)

    remove_expired_file_locks(session, connection.id, context.grant.target_path)
    existing = session.exec(
        select(EditLock).where(EditLock.connection_id == connection.id).where(EditLock.file_path == context.grant.target_path)
    ).first()
    if existing is not None:
        _raise_native_edit_error(
            status_code=status.HTTP_409_CONFLICT,
            code="lock_conflict",
            message=f"File is locked for editing by {existing.locked_by}",
            recoverable=True,
        )

    try:
        lock, raw_capability = _create_lock_authorization(context=context, session=session)
    except IntegrityError as error:
        session.rollback()
        # SQLite reports the indexed columns, not the index name. The winning
        # lock may already be gone by the time the losing request rolls back.
        cause = error.orig
        if (
            isinstance(cause, sqlite3.IntegrityError)
            and cause.sqlite_errorcode == sqlite3.SQLITE_CONSTRAINT_UNIQUE
            and str(cause) == "UNIQUE constraint failed: edit_locks.connection_id, edit_locks.file_path"
        ):
            _raise_native_edit_error(
                status_code=status.HTTP_409_CONFLICT,
                code="lock_conflict",
                message="Another session acquired the edit lock. Retry after that session releases it.",
                recoverable=True,
            )
        raise
    lock_id = lock.id
    try:
        remote = await _remote_reconciliation(
            connection,
            context.grant.target_path,
            on_progress=lambda: _refresh_lock_heartbeat(session, lock_id),
        )
        lock = _store_remote_reconciliation(lock_id, remote, session)
    except Exception as error:
        if not session.is_active:
            session.rollback()
        session.connection().execute(delete(EditLock).where(col(EditLock.id) == lock_id))
        session.commit()
        if isinstance(error, _EditLockVanishedError):
            session.expire_all()
            current_connection = session.get(Connection, context.grant.connection_id)
            if current_connection is not None:
                _require_current_destination(context.grant, current_connection, context.user)
            _raise_native_edit_error(
                status_code=status.HTTP_404_NOT_FOUND,
                code="lock_lost",
                message="The automatic edit lock was lost during SMB reconciliation. Companion will retry.",
                recoverable=True,
            )
        if isinstance(error, _SMBReconciliationChangedError):
            _raise_native_edit_error(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                code="smb_temporarily_busy",
                message=str(error),
                recoverable=True,
            )
        if isinstance(error, SMBOSError | SMBResponseException):
            ntstatus = error.ntstatus if isinstance(error, SMBOSError) else error.status
            if ntstatus == NtStatus.STATUS_ACCESS_DENIED:
                raise file_target_http_error(PermissionError(str(error))) from error
            if ntstatus in {NtStatus.STATUS_OBJECT_NAME_NOT_FOUND, NtStatus.STATUS_OBJECT_PATH_NOT_FOUND}:
                raise file_target_http_error(FileNotFoundError(str(error))) from error
            if ntstatus == NtStatus.STATUS_FILE_IS_A_DIRECTORY:
                raise file_target_http_error(IsADirectoryError(str(error))) from error
            if ntstatus == NtStatus.STATUS_NOT_A_DIRECTORY:
                raise file_target_http_error(NotADirectoryError(str(error))) from error
            code = (
                "smb_temporarily_busy"
                if ntstatus
                in {
                    NtStatus.STATUS_SHARING_VIOLATION,
                    NtStatus.STATUS_DELETE_PENDING,
                    NtStatus.STATUS_INSUFFICIENT_RESOURCES,
                }
                else "file_unavailable"
            )
            _raise_native_edit_error(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                code=code,
                message="The SMB file could not be reconciled right now. Companion will retry automatically.",
                recoverable=True,
            )
        if isinstance(
            error,
            FileNotFoundError | PermissionError | IsADirectoryError | NotADirectoryError | TimeoutError | SMBOperationTimeout,
        ):
            raise file_target_http_error(error) from error
        if isinstance(error, OSError):
            _raise_native_edit_error(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                code="file_unavailable",
                message="The SMB file could not be read for reconciliation. Companion will retry automatically.",
                recoverable=True,
            )
        raise

    token = _create_operation_token(context=context, lock=lock)
    return (
        NativeEditLockResponse(
            contract_version=NATIVE_EDIT_CONTRACT_VERSION,
            lock_id=lock.id,
            lock_capability=raw_capability,
            operation_id=lock.operation_id,
            operation_token=token,
            operation_expires_in=NATIVE_EDIT_OPERATION_TOKEN_EXPIRE_MINUTES * 60,
            renew_after_seconds=NATIVE_EDIT_OPERATION_TOKEN_RENEW_AFTER_SECONDS,
            destination_revision=context.grant.destination_revision,
            canonical_target=context.grant.target_path,
            remote_content=remote,
            created_at=_as_utc(lock.locked_at),
        ),
        lock,
    )


@router.post("/locks", response_model=NativeEditLockResponse)
async def acquire_native_edit_lock(
    body: NativeEditLockRequest,
    grant_token: str = Depends(oauth2_scheme),
    device_id: str = Header(..., alias=NATIVE_EDIT_DEVICE_HEADER),
    session: Session = Depends(get_session),
) -> NativeEditLockResponse:
    """Acquire a fresh destination-fenced lock and calculate remote content."""

    response, _lock = await _acquire_native_lock(
        grant_token=grant_token,
        device_id=device_id,
        body=body,
        session=session,
    )
    return response


@router.post("/locks/{lock_id}/heartbeat", response_model=NativeEditHeartbeatResponse)
async def heartbeat_native_edit_lock(
    lock_id: uuid.UUID,
    body: NativeEditLockControlRequest,
    operation_token: str = Depends(oauth2_scheme),
    device_id: str = Header(..., alias=NATIVE_EDIT_DEVICE_HEADER),
    session: Session = Depends(get_session),
) -> NativeEditHeartbeatResponse:
    """Refresh a live lock only while grant, destination, and capability remain valid."""

    context = _authenticate_operation(operation_token, device_id=device_id, session=session)
    if context.lock_id != lock_id:
        _raise_native_edit_error(
            status_code=status.HTTP_409_CONFLICT,
            code="lock_scope_mismatch",
            message="The operation authorization belongs to another lock",
        )
    connection = get_accessible_connection_or_404(session, context.user, context.connection_id)
    _require_current_destination(context.grant, connection, context.user)
    lock = _validate_active_lock(context, body.lock_capability, session)
    lock.last_heartbeat = _now()
    session.add(lock)
    session.commit()
    payload = decode_access_token(operation_token)
    expires_at = _expiration_datetime(payload.get("exp"))
    remaining = max(0, int((expires_at - _now()).total_seconds()))
    return NativeEditHeartbeatResponse(
        ok=True,
        lock_expires_in=HEARTBEAT_TIMEOUT_SECONDS,
        operation_expires_in=remaining,
    )


@router.delete("/locks/{lock_id}", response_model=NativeEditReleaseResponse)
async def release_native_edit_lock(
    lock_id: uuid.UUID,
    body: NativeEditLockControlRequest,
    operation_token: str = Depends(oauth2_scheme),
    device_id: str = Header(..., alias=NATIVE_EDIT_DEVICE_HEADER),
    session: Session = Depends(get_session),
) -> NativeEditReleaseResponse:
    """Release the lock while retaining the target session and background grant."""

    context = _authenticate_operation(operation_token, device_id=device_id, session=session)
    if context.lock_id != lock_id:
        _raise_native_edit_error(
            status_code=status.HTTP_409_CONFLICT,
            code="lock_scope_mismatch",
            message="The operation authorization belongs to another lock",
        )
    connection = get_accessible_connection_or_404(session, context.user, context.connection_id)
    _require_current_destination(context.grant, connection, context.user)
    lock = _validate_active_lock(context, body.lock_capability, session)
    session.delete(lock)
    session.commit()
    return NativeEditReleaseResponse(released=True)


@router.get("/locks/{lock_id}/download")
async def download_native_edit_original(
    lock_id: uuid.UUID,
    lock_capability: str = Header(..., alias=NATIVE_EDIT_LOCK_CAPABILITY_HEADER),
    operation_token: str = Depends(oauth2_scheme),
    device_id: str = Header(..., alias=NATIVE_EDIT_DEVICE_HEADER),
    session: Session = Depends(get_session),
) -> StreamingResponse:
    """Stream the initial/recovery SMB original under a scoped lock authorization."""

    context = _authenticate_operation(operation_token, device_id=device_id, session=session)
    if context.lock_id != lock_id:
        _raise_native_edit_error(
            status_code=status.HTTP_409_CONFLICT,
            code="lock_scope_mismatch",
            message="The operation authorization belongs to another lock",
        )
    connection = get_accessible_connection_or_404(session, context.user, context.connection_id)
    _require_current_destination(context.grant, connection, context.user)
    _validate_active_lock(context, lock_capability, session)
    backend = build_smb_backend(connection, backend_factory=SMBBackend)
    try:
        await backend.connect()
        file_info = await backend.get_file_info(context.target_path)
    except Exception as error:
        await disconnect_backend_safely(
            backend,
            logger=logger,
            context="native-edit original download metadata",
        )
        raise file_target_http_error(error) from error
    if file_info.type != FileType.FILE:
        await disconnect_backend_safely(backend, logger=logger, context="native-edit original wrong type")
        raise file_target_http_error(IsADirectoryError())
    headers = {
        "Content-Disposition": build_content_disposition("attachment", file_info.name),
        "X-Sambee-Native-Edit-Destination-Revision": str(context.grant.destination_revision),
    }
    if file_info.size is not None:
        headers["Content-Length"] = str(file_info.size)
    return StreamingResponse(
        await prepare_file_streamer(backend, context.target_path),
        media_type=file_info.mime_type or "application/octet-stream",
        headers=headers,
    )


@router.post("/publications/intents", response_model=NativeEditPublicationResponse)
async def create_native_edit_save_intent(
    body: NativeEditSaveIntentRequest,
    operation_token: str = Depends(oauth2_scheme),
    device_id: str = Header(..., alias=NATIVE_EDIT_DEVICE_HEADER),
    lock_capability: str = Header(..., alias=NATIVE_EDIT_LOCK_CAPABILITY_HEADER),
    session: Session = Depends(get_session),
) -> NativeEditPublicationResponse:
    """Durably reserve one non-replayable save ID and exact destination."""

    if not native_edit_publications_enabled():
        _raise_native_edit_error(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            code="new_publications_disabled",
            message="Automatic native-edit publication is disabled; existing receipts and recovery remain available",
            recoverable=True,
        )
    if body.publication_mode == NativeEditPublicationMode.SAVE_AS_COPY:
        _raise_native_edit_error(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            code="save_mode_mismatch",
            message="Save as copy intents must use the lockless save-as-copy endpoint",
        )
    context = _authenticate_operation(operation_token, device_id=device_id, session=session)
    connection = get_accessible_connection_or_404(session, context.user, context.connection_id)
    _require_current_destination(context.grant, connection, context.user)
    lock = _validate_active_lock(context, lock_capability, session)
    if body.destination_revision != context.grant.destination_revision:
        _raise_native_edit_error(
            status_code=status.HTTP_409_CONFLICT,
            code="destination_revision_mismatch",
            message="The save intent uses a stale connection destination revision",
        )
    fingerprint = _request_fingerprint(body, context)
    existing = session.get(NativeEditSaveIntent, body.save_id)
    if existing is not None:
        if existing.request_fingerprint != fingerprint:
            _raise_native_edit_error(
                status_code=status.HTTP_409_CONFLICT,
                code="save_id_reused",
                message="The save ID was already used with different request data",
            )
        _require_intent_grant_scope(existing, context)
        receipt = session.exec(select(NativeEditPublicationReceipt).where(NativeEditPublicationReceipt.save_id == existing.save_id)).first()
        return _publication_response(existing, receipt, reused=True)

    unresolved = session.exec(
        select(NativeEditSaveIntent)
        .where(NativeEditSaveIntent.user_id == context.user.id)
        .where(NativeEditSaveIntent.device_id == context.grant.device_id)
        .where(NativeEditSaveIntent.connection_id == context.connection_id)
        .where(NativeEditSaveIntent.destination_revision == context.grant.destination_revision)
        .where(NativeEditSaveIntent.target_path == context.target_path)
        .where(NativeEditSaveIntent.publication_mode != NativeEditPublicationMode.SAVE_AS_COPY)
        .where(
            col(NativeEditSaveIntent.state).in_(
                [
                    NativeEditSaveState.READY,
                    NativeEditSaveState.STREAMING,
                    NativeEditSaveState.DISPATCHING,
                    NativeEditSaveState.UNCERTAIN,
                ]
            )
        )
    ).first()
    if unresolved is not None:
        if unresolved.state == NativeEditSaveState.READY:
            _raise_native_edit_error(
                status_code=status.HTTP_409_CONFLICT,
                code="prior_save_intent_active",
                message="A prior save intent is still ready for upload. Upload or cancel it before creating a new save intent.",
                mutation_uncertain=False,
                recoverable=True,
            )
        _raise_native_edit_error(
            status_code=status.HTTP_409_CONFLICT,
            code="publication_result_unknown",
            message="A prior save for this target has unresolved publication state. Receipt lookup is required before another upload.",
            mutation_uncertain=True,
            recoverable=True,
        )

    if body.publication_mode == NativeEditPublicationMode.CREATE_IF_MISSING:
        if lock.remote_content_state != "missing":
            _raise_native_edit_error(
                status_code=status.HTTP_409_CONFLICT,
                code="missing_file_state_changed",
                message="Create-only restoration requires a lock recovery result that confirmed the original is missing",
            )
    elif body.publication_mode == NativeEditPublicationMode.REPLACE:
        if lock.remote_content_state != "present":
            _raise_native_edit_error(
                status_code=status.HTTP_409_CONFLICT,
                code="remote_content_unavailable",
                message="Replacement requires a verified current SMB file",
            )
        if body.remote_sha256 != lock.remote_content_sha256:
            _raise_native_edit_error(
                status_code=status.HTTP_409_CONFLICT,
                code="reconciliation_mismatch",
                message="The save uses remote reconciliation data from a different lock result",
            )
        if body.baseline_sha256 != lock.remote_content_sha256:
            _raise_native_edit_error(
                status_code=status.HTTP_409_CONFLICT,
                code="content_conflict",
                message="The current SMB content differs from Companion's confirmed baseline; publish as a copy or recover first",
            )
        if body.content_sha256 == lock.remote_content_sha256:
            _raise_native_edit_error(
                status_code=status.HTTP_409_CONFLICT,
                code="content_already_present",
                message="The requested snapshot already matches the verified SMB content",
            )

    destination_path = context.target_path

    intent = NativeEditSaveIntent(
        save_id=body.save_id,
        grant_id=context.grant.id,
        user_id=context.user.id,
        device_id=context.grant.device_id,
        server_scope=context.grant.server_scope,
        connection_id=context.connection_id,
        destination_revision=context.grant.destination_revision,
        destination_host=context.grant.destination_host,
        destination_port=context.grant.destination_port,
        destination_share=context.grant.destination_share,
        destination_path_prefix=context.grant.destination_path_prefix,
        target_path=context.target_path,
        destination_path=destination_path,
        publication_mode=body.publication_mode,
        content_sha256=body.content_sha256,
        content_size=body.content_size,
        baseline_sha256=body.baseline_sha256,
        remote_sha256=body.remote_sha256,
        lock_id=context.lock_id,
        operation_id=context.operation_id,
        request_fingerprint=fingerprint,
    )
    session.add(intent)
    try:
        session.commit()
    except IntegrityError:
        session.rollback()
        winner = session.get(NativeEditSaveIntent, body.save_id)
        if winner is None:
            raise
        if winner.request_fingerprint != fingerprint:
            _raise_native_edit_error(
                status_code=status.HTTP_409_CONFLICT,
                code="save_id_reused",
                message="The save ID was concurrently used with different request data",
            )
        receipt = session.exec(select(NativeEditPublicationReceipt).where(NativeEditPublicationReceipt.save_id == winner.save_id)).first()
        return _publication_response(winner, receipt, reused=True)
    session.refresh(intent)
    return _publication_response(intent, None)


def _save_as_copy_fingerprint(
    body: NativeEditSaveIntentRequest,
    context: NativeEditGrantContext,
) -> str:
    payload: dict[str, Any] = body.model_dump(mode="json")
    payload.update(
        {
            "grant_id": str(context.grant.id),
            "user_id": str(context.user.id),
            "device_id": context.grant.device_id,
            "connection_id": str(context.grant.connection_id),
            "destination_revision": context.grant.destination_revision,
            "target_path": context.grant.target_path,
        }
    )
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()
    return hashlib.sha256(encoded).hexdigest()


@router.post("/publications/save-as-copy/intents", response_model=NativeEditPublicationResponse)
async def create_native_edit_save_as_copy_intent(
    body: NativeEditSaveIntentRequest,
    grant_token: str = Depends(oauth2_scheme),
    device_id: str = Header(..., alias=NATIVE_EDIT_DEVICE_HEADER),
    session: Session = Depends(get_session),
) -> NativeEditPublicationResponse:
    """Reserve one non-replayable Save as copy intent without locking the original."""

    if not native_edit_publications_enabled():
        _raise_native_edit_error(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            code="new_publications_disabled",
            message="Automatic native-edit publication is disabled; existing receipts and recovery remain available",
            recoverable=True,
        )
    if body.publication_mode != NativeEditPublicationMode.SAVE_AS_COPY:
        _raise_native_edit_error(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            code="save_mode_mismatch",
            message="The lockless save-as-copy endpoint accepts save_as_copy intents only",
        )
    context = _authenticate_grant(grant_token, device_id=device_id, session=session)
    connection = get_accessible_connection_or_404(session, context.user, context.grant.connection_id)
    _require_current_destination(context.grant, connection, context.user)
    if body.destination_revision != context.grant.destination_revision:
        _raise_native_edit_error(
            status_code=status.HTTP_409_CONFLICT,
            code="destination_revision_mismatch",
            message="The save intent uses a stale connection destination revision",
        )

    fingerprint = _save_as_copy_fingerprint(body, context)
    existing = session.get(NativeEditSaveIntent, body.save_id)
    if existing is not None:
        if existing.request_fingerprint != fingerprint:
            _raise_native_edit_error(
                status_code=status.HTTP_409_CONFLICT,
                code="save_id_reused",
                message="The save ID was already used with different request data",
            )
        if not _intent_belongs_to_grant_target(existing, context.grant) or existing.grant_id != context.grant.id:
            _raise_native_edit_error(
                status_code=status.HTTP_403_FORBIDDEN,
                code="save_scope_mismatch",
                message="The save ID does not belong to this background grant",
            )
        receipt = session.exec(select(NativeEditPublicationReceipt).where(NativeEditPublicationReceipt.save_id == existing.save_id)).first()
        return _publication_response(existing, receipt, reused=True)

    unresolved_target = session.exec(
        select(NativeEditSaveIntent)
        .where(NativeEditSaveIntent.user_id == context.user.id)
        .where(NativeEditSaveIntent.device_id == context.grant.device_id)
        .where(NativeEditSaveIntent.connection_id == context.grant.connection_id)
        .where(NativeEditSaveIntent.destination_revision == context.grant.destination_revision)
        .where(NativeEditSaveIntent.target_path == context.grant.target_path)
        .where(NativeEditSaveIntent.publication_mode != NativeEditPublicationMode.SAVE_AS_COPY)
        .where(
            col(NativeEditSaveIntent.state).in_(
                [
                    NativeEditSaveState.STREAMING,
                    NativeEditSaveState.DISPATCHING,
                    NativeEditSaveState.UNCERTAIN,
                ]
            )
        )
    ).first()
    if unresolved_target is not None:
        _raise_native_edit_error(
            status_code=status.HTTP_409_CONFLICT,
            code="publication_result_unknown",
            message="A prior save for this target has unresolved publication state. Receipt lookup is required before another upload.",
            mutation_uncertain=True,
            recoverable=True,
        )

    try:
        destination_path = await _choose_save_as_copy_destination(connection, context.grant.target_path)
    except (FileNotFoundError, PermissionError, NotADirectoryError, TimeoutError) as error:
        raise file_target_http_error(error) from error

    intent = NativeEditSaveIntent(
        save_id=body.save_id,
        grant_id=context.grant.id,
        user_id=context.user.id,
        device_id=context.grant.device_id,
        server_scope=context.grant.server_scope,
        connection_id=context.grant.connection_id,
        destination_revision=context.grant.destination_revision,
        destination_host=context.grant.destination_host,
        destination_port=context.grant.destination_port,
        destination_share=context.grant.destination_share,
        destination_path_prefix=context.grant.destination_path_prefix,
        target_path=context.grant.target_path,
        destination_path=destination_path,
        publication_mode=NativeEditPublicationMode.SAVE_AS_COPY,
        content_sha256=body.content_sha256,
        content_size=body.content_size,
        baseline_sha256=body.baseline_sha256,
        remote_sha256=body.remote_sha256,
        lock_id=NO_EDIT_LOCK,
        operation_id=SAVE_AS_COPY_OPERATION_ID,
        request_fingerprint=fingerprint,
    )
    session.add(intent)
    try:
        session.commit()
    except IntegrityError:
        session.rollback()
        winner = session.get(NativeEditSaveIntent, body.save_id)
        if winner is None:
            raise
        if winner.request_fingerprint != fingerprint:
            _raise_native_edit_error(
                status_code=status.HTTP_409_CONFLICT,
                code="save_id_reused",
                message="The save ID was concurrently used with different request data",
            )
        receipt = session.exec(select(NativeEditPublicationReceipt).where(NativeEditPublicationReceipt.save_id == winner.save_id)).first()
        return _publication_response(winner, receipt, reused=True)
    session.refresh(intent)
    return _publication_response(intent, None)


def _get_grant_transfer_guard(grant_id: uuid.UUID) -> asyncio.Semaphore:
    guard = _grant_transfer_guards.get(grant_id)
    if guard is None:
        guard = asyncio.Semaphore(NATIVE_EDIT_MAX_PER_GRANT_PUBLICATIONS)
        _grant_transfer_guards[grant_id] = guard
    return guard


async def _validated_request_chunks(
    request: Request,
    *,
    expected_size: int,
    expected_sha256: str,
) -> AsyncIterator[bytes]:
    received = 0
    digest = hashlib.sha256()
    async for request_chunk in request.stream():
        offset = 0
        while offset < len(request_chunk):
            chunk = request_chunk[offset : offset + NATIVE_EDIT_STREAM_CHUNK_BYTES]
            offset += len(chunk)
            received += len(chunk)
            if received > expected_size:
                raise NativeEditBodyError(
                    "content_too_large",
                    f"Native-edit body exceeds the declared {expected_size} bytes",
                )
            digest.update(chunk)
            yield chunk
    if received != expected_size:
        raise NativeEditBodyError(
            "content_length_mismatch",
            f"Native-edit body length mismatch: expected {expected_size}, received {received}",
        )
    if not hmac.compare_digest(digest.hexdigest(), expected_sha256):
        raise NativeEditBodyError(
            "content_digest_mismatch",
            "Native-edit body SHA-256 does not match the durable save intent",
        )


async def _execute_native_edit_upload(
    *,
    save_id: uuid.UUID,
    request: Request,
    connection: Connection,
    intent: NativeEditSaveIntent,
    session: Session,
    recheck_before_publish: Callable[[SMBBackend], Any],
) -> NativeEditPublicationResponse:
    """Claim one ready save intent, stream its body, and record its exact outcome."""

    receipt = session.exec(select(NativeEditPublicationReceipt).where(NativeEditPublicationReceipt.save_id == intent.save_id)).first()
    if intent.state == NativeEditSaveState.FAILED:
        _raise_native_edit_error(
            status_code=status.HTTP_409_CONFLICT,
            code=intent.failure_code or "save_already_failed",
            message=intent.failure_message or "This save ID has already failed and cannot be uploaded",
            recoverable=intent.failure_retryable,
            mutation_uncertain=False,
        )
    if receipt is not None or intent.state in {
        NativeEditSaveState.DISPATCHING,
        NativeEditSaveState.PUBLISHED,
        NativeEditSaveState.UNCERTAIN,
    }:
        return _publication_response(intent, receipt, reused=True)
    if intent.state != NativeEditSaveState.READY:
        _raise_native_edit_error(
            status_code=status.HTTP_409_CONFLICT,
            code="publication_in_progress",
            message="This save ID is already owned by another upload request",
            mutation_uncertain=True,
        )
    if not native_edit_publications_enabled():
        _raise_native_edit_error(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            code="new_publications_disabled",
            message="Automatic native-edit publication is disabled; the durable intent remains queued for authorized recovery",
            recoverable=True,
        )

    content_length = request.headers.get("content-length")
    if content_length is None:
        _record_failure(
            session,
            intent,
            code="content_length_required",
            message="Automatic native-edit uploads require a declared Content-Length",
            retryable=False,
        )
        raise HTTPException(
            status_code=status.HTTP_411_LENGTH_REQUIRED,
            detail=NativeEditErrorDetail(
                code="content_length_required",
                message="Automatic native-edit uploads require a declared Content-Length",
            ).model_dump(),
        )
    try:
        declared_size = int(content_length)
    except ValueError:
        _raise_native_edit_error(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            code="content_length_invalid",
            message="The Content-Length header is invalid",
        )
    if declared_size != intent.content_size:
        _record_failure(
            session,
            intent,
            code="content_length_mismatch",
            message=f"Upload length {declared_size} does not match save intent length {intent.content_size}",
            retryable=False,
        )
        _raise_native_edit_error(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            code="content_length_mismatch",
            message=f"Upload length {declared_size} does not match save intent length {intent.content_size}",
        )

    claim_time = _now()
    claim_result = session.connection().execute(
        update(NativeEditSaveIntent)
        .where(col(NativeEditSaveIntent.save_id) == intent.save_id)
        .where(col(NativeEditSaveIntent.state) == NativeEditSaveState.READY)
        .values(
            state=NativeEditSaveState.STREAMING,
            upload_started_at=claim_time,
            updated_at=claim_time,
        )
    )
    try:
        session.commit()
    except IntegrityError:
        session.rollback()
        _raise_native_edit_error(
            status_code=status.HTTP_409_CONFLICT,
            code="publication_in_progress",
            message="The save ID cannot be uploaded more than once",
        )
    if claim_result.rowcount != 1:
        session.refresh(intent)
        refreshed_state: NativeEditSaveState = NativeEditSaveState(intent.state)
        if refreshed_state == NativeEditSaveState.FAILED:
            _raise_native_edit_error(
                status_code=status.HTTP_409_CONFLICT,
                code=intent.failure_code or "save_already_failed",
                message=intent.failure_message or "This save ID has already failed and cannot be uploaded",
                recoverable=intent.failure_retryable,
                mutation_uncertain=False,
            )
        _raise_native_edit_error(
            status_code=status.HTTP_409_CONFLICT,
            code="publication_in_progress",
            message="The save ID is already owned by another upload request",
            mutation_uncertain=True,
        )
    session.refresh(intent)

    backend = build_smb_backend(connection, backend_factory=SMBBackend)
    before_publish_completed = False

    async def before_publish() -> None:
        nonlocal before_publish_completed
        session.refresh(intent)
        if intent.state != NativeEditSaveState.STREAMING:
            _raise_native_edit_error(
                status_code=status.HTTP_409_CONFLICT,
                code="save_state_changed",
                message="The durable save intent changed before publication",
            )
        await recheck_before_publish(backend)
        before_publish_completed = True

    try:
        async with _get_grant_transfer_guard(intent.grant_id):
            async with _publication_slots:
                await backend.connect()
                await backend.stage_and_publish_native_edit_from_stream(
                    intent.destination_path,
                    _validated_request_chunks(
                        request,
                        expected_size=intent.content_size,
                        expected_sha256=intent.content_sha256,
                    ),
                    expected_size=intent.content_size,
                    expected_sha256=intent.content_sha256,
                    replace=intent.publication_mode == NativeEditPublicationMode.REPLACE,
                    before_publish=before_publish,
                )
        receipt = _record_publication(session, intent)
        return _publication_response(intent, receipt)
    except HTTPException as error:
        raw_detail: Any = error.detail
        detail: dict[str, Any] = raw_detail if isinstance(raw_detail, dict) else {}
        _record_failure(
            session,
            intent,
            code=str(detail.get("code", "prepublication_rejected")),
            message=str(detail.get("message", str(error))),
            retryable=bool(detail.get("recoverable", False)),
        )
        raise
    except NativeEditBodyError as error:
        _record_failure(session, intent, code=error.code, message=str(error), retryable=False)
        _raise_native_edit_error(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            code=error.code,
            message=str(error),
        )
    except ClientDisconnect:
        if before_publish_completed:
            _record_uncertain(
                session,
                intent,
                "The client disconnected after the protected rename was dispatched",
            )
            _raise_native_edit_error(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                code="publication_result_unknown",
                message="The SMB rename outcome was not confirmed. Check the receipt before retrying.",
                recoverable=True,
                mutation_uncertain=True,
            )
        _record_failure(
            session,
            intent,
            code="request_interrupted",
            message="The native-edit request ended before protected publication was dispatched",
            retryable=True,
        )
        _raise_native_edit_error(
            status_code=status.HTTP_409_CONFLICT,
            code="request_interrupted",
            message="The native-edit request ended before protected publication was dispatched",
            recoverable=True,
        )
    except SMBMutationUncertain as error:
        _record_uncertain(session, intent, str(error))
        _raise_native_edit_error(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            code="publication_result_unknown",
            message="The SMB rename reply was not confirmed. Do not replay this save ID; look up its receipt.",
            recoverable=True,
            mutation_uncertain=True,
        )
    except SMBNativeEditPublicationUnsupported as error:
        _record_failure(
            session,
            intent,
            code="protected_publication_unsupported",
            message=str(error),
            retryable=False,
        )
        _raise_native_edit_error(
            status_code=status.HTTP_501_NOT_IMPLEMENTED,
            code="protected_publication_unsupported",
            message=str(error),
        )
    except SMBNativeEditPublicationRejected as error:
        _record_failure(
            session,
            intent,
            code=error.code,
            message=str(error),
            retryable=error.retryable,
        )
        _raise_native_edit_error(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE if error.retryable else status.HTTP_409_CONFLICT,
            code=error.code,
            message=str(error),
            recoverable=error.retryable,
        )
    except FileExistsError:
        _record_failure(
            session,
            intent,
            code="destination_conflict",
            message="The exact create-only destination appeared before publication",
            retryable=False,
        )
        _raise_native_edit_error(
            status_code=status.HTTP_409_CONFLICT,
            code="destination_conflict",
            message="The exact create-only destination appeared before publication",
        )
    except PermissionError as error:
        _record_failure(session, intent, code="smb_access_failure", message=str(error), retryable=False)
        raise file_target_http_error(error) from error
    except FileNotFoundError as error:
        _record_failure(session, intent, code="remote_path_not_found", message=str(error), retryable=False)
        raise file_target_http_error(error) from error
    except IsADirectoryError as error:
        _record_failure(session, intent, code="remote_target_is_directory", message=str(error), retryable=False)
        raise file_target_http_error(error) from error
    except NotADirectoryError as error:
        _record_failure(session, intent, code="remote_parent_not_directory", message=str(error), retryable=False)
        raise file_target_http_error(error) from error
    except (SMBOSError, SMBResponseException) as error:
        ntstatus = error.ntstatus if isinstance(error, SMBOSError) else error.status
        retryable = ntstatus in {
            NtStatus.STATUS_SHARING_VIOLATION,
            NtStatus.STATUS_DELETE_PENDING,
            NtStatus.STATUS_INSUFFICIENT_RESOURCES,
        }
        code = "smb_temporarily_busy" if retryable else "smb_publication_rejected"
        _record_failure(session, intent, code=code, message=str(error), retryable=retryable)
        _raise_native_edit_error(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE if retryable else status.HTTP_409_CONFLICT,
            code=code,
            message=str(error),
            recoverable=retryable,
        )
    except (TimeoutError, SMBOperationTimeout) as error:
        if before_publish_completed:
            _record_uncertain(session, intent, str(error))
            _raise_native_edit_error(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                code="publication_result_unknown",
                message="The SMB rename outcome was not confirmed. Check the receipt before taking another action.",
                recoverable=True,
                mutation_uncertain=True,
            )
        _record_failure(
            session,
            intent,
            code="staging_timeout",
            message="Protected SMB staging did not complete; no rename was dispatched",
            retryable=True,
        )
        _raise_native_edit_error(
            status_code=status.HTTP_504_GATEWAY_TIMEOUT,
            code="staging_timeout",
            message="Protected SMB staging timed out before publication",
            recoverable=True,
        )
    except (OSError, ValueError) as error:
        if before_publish_completed:
            _record_uncertain(session, intent, str(error))
            _raise_native_edit_error(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                code="publication_result_unknown",
                message="The SMB publication result is uncertain. Receipt lookup is required.",
                recoverable=True,
                mutation_uncertain=True,
            )
        _record_failure(
            session,
            intent,
            code="staging_failed",
            message=str(error),
            retryable=False,
        )
        _raise_native_edit_error(
            status_code=status.HTTP_409_CONFLICT,
            code="staging_failed",
            message=str(error),
        )
    except asyncio.CancelledError:
        if not session.is_active:
            session.rollback()
        session.refresh(intent)
        if before_publish_completed:
            _record_uncertain(
                session,
                intent,
                "The publication request was cancelled after the protected rename was dispatched",
            )
        else:
            _record_failure(
                session,
                intent,
                code="request_cancelled",
                message="The native-edit request was cancelled before rename dispatch",
                retryable=True,
            )
        raise
    except Exception as error:
        session.rollback()
        session.refresh(intent)
        if before_publish_completed:
            _record_uncertain(session, intent, str(error))
            _raise_native_edit_error(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                code="publication_result_unknown",
                message="The SMB publication result could not be confirmed. Check its receipt before retrying.",
                mutation_uncertain=True,
                recoverable=True,
            )
        _record_failure(
            session,
            intent,
            code="publication_setup_failed",
            message=str(error),
            retryable=True,
        )
        _raise_native_edit_error(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            code="publication_setup_failed",
            message="Native-edit staging failed before the protected rename was dispatched",
            recoverable=True,
        )
    finally:
        await disconnect_backend_safely(
            backend,
            logger=logger,
            context=f"native-edit publication save_id={save_id}",
        )


@router.put("/publications/{save_id}/content", response_model=NativeEditPublicationResponse)
async def upload_native_edit_content(
    save_id: uuid.UUID,
    request: Request,
    operation_token: str = Depends(oauth2_scheme),
    device_id: str = Header(..., alias=NATIVE_EDIT_DEVICE_HEADER),
    lock_capability: str = Header(..., alias=NATIVE_EDIT_LOCK_CAPABILITY_HEADER),
    session: Session = Depends(get_session),
) -> NativeEditPublicationResponse:
    """Stream a raw body to protected SMB staging and publish it at most once."""

    context = _authenticate_operation(operation_token, device_id=device_id, session=session)
    connection = get_accessible_connection_or_404(session, context.user, context.connection_id)
    _require_current_destination(context.grant, connection, context.user)
    _validate_active_lock(context, lock_capability, session)

    intent = session.get(NativeEditSaveIntent, save_id)
    if intent is None:
        _raise_native_edit_error(
            status_code=status.HTTP_404_NOT_FOUND,
            code="save_not_found",
            message="The save ID has no durable native-edit intent",
        )
    _require_intent_scope(intent, context)
    return await _execute_native_edit_upload(
        save_id=save_id,
        request=request,
        connection=connection,
        intent=intent,
        session=session,
        recheck_before_publish=lambda backend: _recheck_before_publish(
            operation_token=operation_token,
            device_id=device_id,
            lock_capability=lock_capability,
            intent=intent,
            session=session,
            backend=backend,
        ),
    )


@router.put("/publications/save-as-copy/{save_id}/content", response_model=NativeEditPublicationResponse)
async def upload_native_edit_save_as_copy_content(
    save_id: uuid.UUID,
    request: Request,
    grant_token: str = Depends(oauth2_scheme),
    device_id: str = Header(..., alias=NATIVE_EDIT_DEVICE_HEADER),
    session: Session = Depends(get_session),
) -> NativeEditPublicationResponse:
    """Stream a Save as copy snapshot without holding an edit lock on the original."""

    context = _authenticate_grant(grant_token, device_id=device_id, session=session)
    connection = get_accessible_connection_or_404(session, context.user, context.grant.connection_id)
    _require_current_destination(context.grant, connection, context.user)

    intent = session.get(NativeEditSaveIntent, save_id)
    if intent is None:
        _raise_native_edit_error(
            status_code=status.HTTP_404_NOT_FOUND,
            code="save_not_found",
            message="The save ID has no durable native-edit intent",
        )
    if not _intent_belongs_to_grant_target(intent, context.grant) or intent.grant_id != context.grant.id:
        _raise_native_edit_error(
            status_code=status.HTTP_403_FORBIDDEN,
            code="save_scope_mismatch",
            message="The save ID does not belong to this background grant",
        )
    if intent.publication_mode != NativeEditPublicationMode.SAVE_AS_COPY:
        _raise_native_edit_error(
            status_code=status.HTTP_409_CONFLICT,
            code="save_mode_mismatch",
            message="The lockless save-as-copy upload accepts save_as_copy intents only",
        )
    return await _execute_native_edit_upload(
        save_id=save_id,
        request=request,
        connection=connection,
        intent=intent,
        session=session,
        recheck_before_publish=lambda backend: _recheck_save_as_copy_before_publish(
            grant_token=grant_token,
            device_id=device_id,
            intent=intent,
            session=session,
            backend=backend,
        ),
    )


@router.post("/publications/{save_id}/cancel", response_model=NativeEditPublicationResponse)
async def cancel_native_edit_publication(
    save_id: uuid.UUID,
    unstarted: NativeEditPublicationContent | None = None,
    grant_token: str = Depends(oauth2_scheme),
    device_id: str = Header(..., alias=NATIVE_EDIT_DEVICE_HEADER),
    session: Session = Depends(get_session),
) -> NativeEditPublicationResponse:
    """Prevent any future upload for a READY or not-yet-created intent."""

    cancel_code = "cancelled_before_upload"
    context = _authenticate_grant(grant_token, device_id=device_id, session=session)
    intent = session.get(NativeEditSaveIntent, save_id)
    if intent is None and unstarted is not None:
        grant = context.grant
        # Use the same primary key as intent creation so either this fence or
        # a concurrent POST wins. Never record a failure over a claimed upload.
        fence = NativeEditSaveIntent(
            save_id=save_id,
            grant_id=grant.id,
            user_id=grant.user_id,
            device_id=grant.device_id,
            server_scope=grant.server_scope,
            connection_id=grant.connection_id,
            destination_revision=grant.destination_revision,
            destination_host=grant.destination_host,
            destination_port=grant.destination_port,
            destination_share=grant.destination_share,
            destination_path_prefix=grant.destination_path_prefix,
            target_path=grant.target_path,
            destination_path=grant.target_path,
            publication_mode=unstarted.publication_mode,
            content_sha256=unstarted.content_sha256,
            content_size=unstarted.content_size,
            lock_id=NO_EDIT_LOCK,
            operation_id=CANCELLED_UNSTARTED_OPERATION_ID,
            request_fingerprint=CANCELLED_UNSTARTED_OPERATION_ID,
        )
        try:
            receipt = _record_failure(
                session,
                fence,
                code=cancel_code,
                message="The save ID was fenced before the intent was created",
                retryable=True,
            )
        except IntegrityError:
            session.rollback()
            intent = session.get(NativeEditSaveIntent, save_id)
            if intent is None:
                raise
        else:
            return _publication_response(fence, receipt)
    if intent is None or not _intent_belongs_to_grant_target(intent, context.grant):
        _raise_native_edit_error(
            status_code=status.HTTP_404_NOT_FOUND,
            code="receipt_not_found",
            message="The publication intent is not available for this background grant",
        )
    if intent.state == NativeEditSaveState.READY:
        cancel_result = session.connection().execute(
            update(NativeEditSaveIntent)
            .where(col(NativeEditSaveIntent.save_id) == intent.save_id)
            .where(col(NativeEditSaveIntent.state) == NativeEditSaveState.READY)
            .values(state=NativeEditSaveState.FAILED)
        )
        if cancel_result.rowcount == 1:
            receipt = _record_failure(
                session,
                intent,
                code=cancel_code,
                message="The save intent was cancelled before upload started",
                retryable=True,
            )
            return _publication_response(intent, receipt)
        session.refresh(intent)

    existing_receipt = session.exec(select(NativeEditPublicationReceipt).where(NativeEditPublicationReceipt.save_id == intent.save_id)).first()
    return _publication_response(intent, existing_receipt, reused=True)


@router.get("/publications/{save_id}", response_model=NativeEditPublicationResponse)
async def lookup_native_edit_publication(
    save_id: uuid.UUID,
    grant_token: str = Depends(oauth2_scheme),
    device_id: str = Header(..., alias=NATIVE_EDIT_DEVICE_HEADER),
    session: Session = Depends(get_session),
) -> NativeEditPublicationResponse:
    """Look up a durable receipt after lost replies without requiring a live lock."""

    context = _authenticate_grant(grant_token, device_id=device_id, session=session)
    intent = session.get(NativeEditSaveIntent, save_id)
    if intent is None or not _intent_belongs_to_grant_target(intent, context.grant):
        _raise_native_edit_error(
            status_code=status.HTTP_404_NOT_FOUND,
            code="receipt_not_found",
            message="The publication receipt is not available for this background grant",
        )
    receipt = session.exec(select(NativeEditPublicationReceipt).where(NativeEditPublicationReceipt.save_id == intent.save_id)).first()
    return _publication_response(intent, receipt)
