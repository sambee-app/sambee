"""Durable grants, save intents, and receipts for automatic native editing."""

import uuid
from datetime import datetime, timezone

from sqlalchemy import Index, text
from sqlmodel import Field, SQLModel

from app.core.native_edit_contract import (
    NativeEditPublicationMode,
    NativeEditReceiptOutcome,
    NativeEditSaveState,
)


class NativeEditGrant(SQLModel, table=True):
    """Revocable long-lived authorization for one Companion target session."""

    __tablename__ = "native_edit_grants"
    __table_args__ = (
        Index(
            "uq_native_edit_grants_active_target_session",
            "server_scope",
            "user_id",
            "device_id",
            "connection_id",
            "destination_revision",
            "target_path",
            unique=True,
            sqlite_where=text("revoked_at IS NULL"),
        ),
    )

    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    token_hash: str = Field(unique=True, index=True, max_length=64)
    server_scope: str = Field(index=True, max_length=32)
    user_id: uuid.UUID = Field(index=True)
    user_token_version: int = Field(index=True, ge=0)
    device_id: str = Field(index=True, max_length=128)
    companion_version: str = Field(max_length=64)
    platform: str = Field(max_length=32)
    connection_id: uuid.UUID = Field(index=True)
    destination_revision: int = Field(index=True, ge=1)
    destination_host: str
    destination_port: int
    destination_share: str
    destination_path_prefix: str = ""
    target_path: str = Field(index=True)
    created_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc), index=True)
    last_used_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc), index=True)
    revoked_at: datetime | None = Field(default=None, index=True)
    revocation_reason: str | None = Field(default=None, max_length=256)


class NativeEditSaveIntent(SQLModel, table=True):
    """One durable, idempotent, non-replayable automatic publication."""

    __tablename__ = "native_edit_save_intents"

    save_id: uuid.UUID = Field(primary_key=True)
    grant_id: uuid.UUID = Field(index=True)
    user_id: uuid.UUID = Field(index=True)
    device_id: str = Field(index=True, max_length=128)
    server_scope: str = Field(max_length=32)
    connection_id: uuid.UUID = Field(index=True)
    destination_revision: int = Field(index=True, ge=1)
    destination_host: str
    destination_port: int
    destination_share: str
    destination_path_prefix: str = ""
    target_path: str = Field(index=True)
    destination_path: str = Field(index=True)
    publication_mode: NativeEditPublicationMode = Field(index=True)
    content_sha256: str = Field(index=True, max_length=64)
    content_size: int = Field(ge=0)
    baseline_sha256: str | None = Field(default=None, max_length=64)
    remote_sha256: str | None = Field(default=None, max_length=64)
    lock_id: uuid.UUID = Field(index=True)
    operation_id: str = Field(index=True, max_length=64)
    request_fingerprint: str = Field(index=True, max_length=64)
    state: NativeEditSaveState = Field(default=NativeEditSaveState.READY, index=True)
    failure_code: str | None = Field(default=None, max_length=96)
    failure_message: str | None = Field(default=None, max_length=500)
    failure_retryable: bool = Field(default=False)
    created_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc), index=True)
    updated_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc), index=True)
    upload_started_at: datetime | None = None
    dispatch_started_at: datetime | None = Field(default=None, index=True)
    completed_at: datetime | None = Field(default=None, index=True)


class NativeEditPublicationReceipt(SQLModel, table=True):
    """Conclusive publication record, independent from a live edit lock."""

    __tablename__ = "native_edit_publication_receipts"

    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)
    save_id: uuid.UUID = Field(unique=True, index=True)
    grant_id: uuid.UUID = Field(index=True)
    user_id: uuid.UUID = Field(index=True)
    server_scope: str = Field(max_length=32)
    connection_id: uuid.UUID = Field(index=True)
    outcome: NativeEditReceiptOutcome = Field(index=True)
    destination_host: str
    destination_port: int
    destination_share: str
    destination_path_prefix: str = ""
    target_path: str
    destination_path: str
    destination_revision: int = Field(ge=1)
    content_sha256: str = Field(max_length=64)
    content_size: int = Field(ge=0)
    failure_code: str | None = Field(default=None, max_length=96)
    failure_message: str | None = Field(default=None, max_length=500)
    completed_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc), index=True)
