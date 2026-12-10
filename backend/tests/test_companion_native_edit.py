"""Focused contract tests for automatic Companion native editing."""

import hashlib
import uuid
from collections.abc import AsyncIterator
from datetime import datetime, timezone
from pathlib import PurePosixPath
from typing import Any
from unittest.mock import AsyncMock, patch

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import inspect, text
from sqlmodel import Session, col, create_engine, select

from app.api import companion_native_edit
from app.core.native_edit_contract import (
    NATIVE_EDIT_CONTRACT_VERSION,
    NATIVE_EDIT_DEVICE_HEADER,
    NATIVE_EDIT_LOCK_CAPABILITY_HEADER,
    NATIVE_EDIT_SERVER_PUBLICATION_SWITCH,
)
from app.db.migrations import _apply_native_edit_contract_migration
from app.models.connection import Connection
from app.models.edit_lock import EditLock
from app.models.file import FileInfo, FileType
from app.models.native_edit import NativeEditGrant, NativeEditPublicationReceipt, NativeEditSaveIntent
from app.services.native_edit_recovery import recover_interrupted_native_edit_saves
from app.storage.smb_errors import (
    SMBMutationUncertain,
    SMBNativeEditPublicationRejected,
    SMBNativeEditPublicationUnsupported,
)

DEVICE_ID = "windows-device-01"
TARGET_PATH = "docs/report.docx"
BASE_URL = "/api/companion/native-edit/v1"


class MemoryNativeEditBackend:
    """Bounded in-memory SMB stand-in that still consumes the real request stream."""

    def __init__(self, content: bytes = b"baseline") -> None:
        self.content = content
        self.remote_file_exists = True
        self.parent_exists = True
        self.files: set[str] = set()
        self.publications = 0
        self.last_destination: str | None = None
        self.last_replace: bool | None = None
        self.published_content: bytes | None = None
        self.disconnects = 0
        self.interrupt_after_dispatch = False
        self.unsupported_after_dispatch = False
        self.conflict_after_dispatch = False
        self.before_publish: Any = None

    async def connect(self) -> None:
        return None

    async def disconnect(self) -> None:
        self.disconnects += 1

    async def get_file_info(self, path: str) -> FileInfo:
        if path == "":
            path_type = FileType.DIRECTORY
        elif path == "docs":
            if not self.parent_exists:
                raise FileNotFoundError(path)
            path_type = FileType.DIRECTORY
        elif path == TARGET_PATH:
            if not self.remote_file_exists:
                raise FileNotFoundError(path)
            path_type = FileType.FILE
        else:
            path_type = FileType.FILE
        return FileInfo(
            name=PurePosixPath(path).name or "root",
            path=path,
            type=path_type,
            size=len(self.content) if path_type == FileType.FILE else None,
            modified_at=datetime.now(timezone.utc),
            stable_id="memory-file",
        )

    async def read_file(self, path: str) -> AsyncIterator[bytes]:
        del path
        midpoint = max(1, len(self.content) // 2)
        yield self.content[:midpoint]
        yield self.content[midpoint:]

    async def file_exists(self, path: str) -> bool:
        return path in self.files

    async def check_write_access(self, path: str) -> None:
        if path != TARGET_PATH or not self.remote_file_exists:
            raise PermissionError(path)

    async def check_directory_add_file_access(self, path: str) -> None:
        if not self.parent_exists or path not in {"", "docs"}:
            raise PermissionError(path)

    async def stage_and_publish_native_edit_from_stream(
        self,
        path: str,
        stream: AsyncIterator[bytes],
        *,
        expected_size: int,
        expected_sha256: str,
        replace: bool,
        before_publish: Any,
    ) -> int:
        chunks = [chunk async for chunk in stream]
        data = b"".join(chunks)
        assert len(data) == expected_size
        assert hashlib.sha256(data).hexdigest() == expected_sha256
        self.last_destination = path
        self.last_replace = replace
        if self.before_publish is not None:
            self.before_publish()
        await before_publish()
        if self.interrupt_after_dispatch:
            raise SMBMutationUncertain()
        if self.unsupported_after_dispatch:
            raise SMBNativeEditPublicationUnsupported("protected rename is unsupported")
        if self.conflict_after_dispatch:
            raise FileExistsError(path)
        self.publications += 1
        self.published_content = data
        return len(data)


def grant_headers(grant: dict[str, Any]) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {grant['grant_token']}",
        NATIVE_EDIT_DEVICE_HEADER: DEVICE_ID,
    }


def operation_headers(lock: dict[str, Any]) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {lock['operation_token']}",
        NATIVE_EDIT_DEVICE_HEADER: DEVICE_ID,
        NATIVE_EDIT_LOCK_CAPABILITY_HEADER: lock["lock_capability"],
    }


def bootstrap_request(connection: Connection) -> dict[str, Any]:
    return {
        "contract_version": NATIVE_EDIT_CONTRACT_VERSION,
        "companion_version": "3.0.22",
        "platform": "windows",
        "connection_id": str(connection.id),
        "path": f"/{TARGET_PATH}",
    }


@pytest.fixture(name="memory_native_edit_backend")
def memory_native_edit_backend_fixture(monkeypatch: pytest.MonkeyPatch) -> MemoryNativeEditBackend:
    backend = MemoryNativeEditBackend()
    monkeypatch.setattr(
        "app.api.companion_native_edit.build_smb_backend",
        lambda _connection, **_kwargs: backend,
    )
    return backend


def issue_grant(
    client: TestClient,
    auth_headers: dict[str, str],
    connection: Connection,
    *,
    attached: bool = False,
    replace_unavailable_grant: bool = False,
) -> dict[str, Any]:
    bootstrap = client.post(
        f"{BASE_URL}/bootstrap",
        headers=auth_headers,
        json=bootstrap_request(connection),
    )
    assert bootstrap.status_code == 200
    exchange = client.post(
        f"{BASE_URL}/grants/exchange",
        json={
            "uri_token": bootstrap.json()["uri_token"],
            "device_id": DEVICE_ID,
            "replace_unavailable_grant": replace_unavailable_grant,
        },
    )
    assert exchange.status_code == 200
    response = exchange.json()
    assert response["account_id"] == str(uuid.UUID(response["account_id"]))
    assert response["attached"] is attached
    if attached:
        assert response["grant_token"] is None
    else:
        assert isinstance(response["grant_token"], str) and response["grant_token"]
    assert {
        "contract_version",
        "account_id",
        "grant_id",
        "grant_token",
        "attached",
        "device_id",
        "server_scope",
        "connection_id",
        "destination_revision",
        "canonical_target",
        "expires_in",
        "max_companion_concurrent_publications",
    } <= response.keys()
    return response


def acquire_lock(
    client: TestClient,
    grant: dict[str, Any],
) -> dict[str, Any]:
    response = client.post(
        f"{BASE_URL}/locks",
        headers=grant_headers(grant),
        json={"destination_revision": grant["destination_revision"]},
    )
    assert response.status_code == 200
    return response.json()


def create_intent(
    client: TestClient,
    lock: dict[str, Any],
    content: bytes,
    *,
    save_id: uuid.UUID | None = None,
    mode: str = "replace",
) -> tuple[uuid.UUID, dict[str, Any]]:
    selected_save_id = save_id or uuid.uuid4()
    response = client.post(
        f"{BASE_URL}/publications/intents",
        headers=operation_headers(lock),
        json={
            "save_id": str(selected_save_id),
            "destination_revision": lock["destination_revision"],
            "content_sha256": hashlib.sha256(content).hexdigest(),
            "content_size": len(content),
            "publication_mode": mode,
            "baseline_sha256": hashlib.sha256(b"baseline").hexdigest(),
            "remote_sha256": hashlib.sha256(b"baseline").hexdigest(),
        },
    )
    assert response.status_code == 200, response.text
    return selected_save_id, response.json()


def upload_content(
    client: TestClient,
    lock: dict[str, Any],
    save_id: uuid.UUID,
    content: bytes,
) -> Any:
    return client.put(
        f"{BASE_URL}/publications/{save_id}/content",
        headers={
            **operation_headers(lock),
            "Content-Type": "application/octet-stream",
        },
        content=content,
    )


def test_capability_negotiation_fails_closed(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    test_connection: Connection,
) -> None:
    request = bootstrap_request(test_connection)
    request["contract_version"] = 1
    request["companion_version"] = "3.0.21"
    response = client.post(f"{BASE_URL}/capabilities", headers=auth_headers_admin, json=request)
    assert response.status_code == 200
    assert response.json()["supported"] is False
    assert response.json()["reason_code"] == "companion_version_unsupported"

    request["companion_version"] = "3.0.22"
    request["platform"] = "linux"
    response = client.post(f"{BASE_URL}/capabilities", headers=auth_headers_admin, json=request)
    assert response.json()["reason_code"] == "platform_unsupported"
    bootstrap = client.post(f"{BASE_URL}/bootstrap", headers=auth_headers_admin, json=request)
    assert bootstrap.status_code == 426


def test_global_native_edit_contract_probe_requires_auth_and_survives_rollback(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    unauthenticated = client.get(f"{BASE_URL}/contract")
    assert unauthenticated.status_code == 401

    response = client.get(f"{BASE_URL}/contract", headers=auth_headers_admin)
    assert response.status_code == 200
    assert response.json() == {
        "contract_version": NATIVE_EDIT_CONTRACT_VERSION,
        "supported": True,
        "new_publications_enabled": True,
        "minimum_companion_version": "3.0.22",
        "receipt_lookup_enabled": True,
    }

    monkeypatch.setenv(NATIVE_EDIT_SERVER_PUBLICATION_SWITCH, "off")
    rollback = client.get(f"{BASE_URL}/contract", headers=auth_headers_admin)
    assert rollback.status_code == 200
    assert rollback.json()["supported"] is True
    assert rollback.json()["new_publications_enabled"] is False
    assert rollback.json()["receipt_lookup_enabled"] is True


def test_browser_uri_token_negotiates_automatic_contract_boundary(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    test_connection: Connection,
    admin_user: Any,
) -> None:
    response = client.post(
        "/api/companion/uri-token",
        headers=auth_headers_admin,
        json={
            "connection_id": str(test_connection.id),
            "path": f"/{TARGET_PATH}",
            "native_edit_contract_version": 1,
            "automatic_sync": True,
        },
    )
    assert response.status_code == 200
    assert response.json()["native_edit_contract_version"] == 1
    assert response.json()["automatic_sync"] is True

    exchanged = client.post(
        f"{BASE_URL}/grants/exchange",
        json={
            "uri_token": response.json()["uri_token"],
            "device_id": DEVICE_ID,
            "companion_version": "3.0.22",
            "platform": "windows",
        },
    )
    assert exchanged.status_code == 200
    assert exchanged.json()["account_id"] == str(admin_user.id)
    assert exchanged.json()["attached"] is False
    assert isinstance(exchanged.json()["grant_token"], str)
    assert exchanged.json()["canonical_target"] == TARGET_PATH


def test_grant_exchange_rejects_client_supplied_account_identity(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    test_connection: Connection,
) -> None:
    bootstrap = client.post(
        f"{BASE_URL}/bootstrap",
        headers=auth_headers_admin,
        json=bootstrap_request(test_connection),
    )
    assert bootstrap.status_code == 200
    attempted = client.post(
        f"{BASE_URL}/grants/exchange",
        json={
            "uri_token": bootstrap.json()["uri_token"],
            "device_id": DEVICE_ID,
            "companion_version": "3.0.22",
            "platform": "windows",
            "account_id": str(uuid.uuid4()),
        },
    )
    assert attempted.status_code == 422


@pytest.mark.parametrize("replacement_flag", [1, "true", "false"])
def test_grant_exchange_recovery_flag_is_strict_boolean(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    test_connection: Connection,
    replacement_flag: Any,
) -> None:
    bootstrap = client.post(
        f"{BASE_URL}/bootstrap",
        headers=auth_headers_admin,
        json=bootstrap_request(test_connection),
    )
    assert bootstrap.status_code == 200
    attempted = client.post(
        f"{BASE_URL}/grants/exchange",
        json={
            "uri_token": bootstrap.json()["uri_token"],
            "device_id": DEVICE_ID,
            "replace_unavailable_grant": replacement_flag,
        },
    )
    assert attempted.status_code == 422


def test_grant_is_scoped_and_revocable(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    test_connection: Connection,
    memory_native_edit_backend: MemoryNativeEditBackend,
    session: Session,
) -> None:
    del memory_native_edit_backend
    grant = issue_grant(client, auth_headers_admin, test_connection)
    persisted_grant = session.get(NativeEditGrant, uuid.UUID(grant["grant_id"]))
    assert persisted_grant is not None
    assert persisted_grant.token_hash != grant["grant_token"]
    assert grant["grant_token"] not in persisted_grant.token_hash
    wrong_device = client.post(
        f"{BASE_URL}/locks",
        headers={
            "Authorization": f"Bearer {grant['grant_token']}",
            NATIVE_EDIT_DEVICE_HEADER: "different-device",
        },
        json={"destination_revision": grant["destination_revision"]},
    )
    assert wrong_device.status_code == 403

    revoked = client.delete(f"{BASE_URL}/grants/{grant['grant_id']}", headers=auth_headers_admin)
    assert revoked.status_code == 200
    blocked = client.post(
        f"{BASE_URL}/locks",
        headers=grant_headers(grant),
        json={"destination_revision": grant["destination_revision"]},
    )
    assert blocked.status_code == 401
    assert blocked.json()["detail"]["code"] == "grant_invalid"


def test_lock_insert_race_returns_recoverable_conflict(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    test_connection: Connection,
    memory_native_edit_backend: MemoryNativeEditBackend,
) -> None:
    grant = issue_grant(client, auth_headers_admin, test_connection)
    create_lock = companion_native_edit._create_lock_authorization

    def insert_competing_lock(**kwargs: Any) -> tuple[EditLock, str]:
        create_lock(**kwargs)
        return create_lock(**kwargs)

    with patch.object(companion_native_edit, "_create_lock_authorization", side_effect=insert_competing_lock):
        response = client.post(
            f"{BASE_URL}/locks",
            headers=grant_headers(grant),
            json={"destination_revision": grant["destination_revision"]},
        )

    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "lock_conflict"
    assert response.json()["detail"]["recoverable"] is True


def test_duplicate_open_attaches_without_replacing_grant_or_live_lock(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    test_connection: Connection,
    memory_native_edit_backend: MemoryNativeEditBackend,
    session: Session,
) -> None:
    del memory_native_edit_backend
    first = issue_grant(client, auth_headers_admin, test_connection)
    lock = acquire_lock(client, first)
    attached = issue_grant(client, auth_headers_admin, test_connection, attached=True)

    assert attached["grant_id"] == first["grant_id"]
    assert attached["account_id"] == first["account_id"]
    assert attached["server_scope"] == first["server_scope"]
    assert attached["grant_token"] is None

    persisted_grant = session.get(NativeEditGrant, uuid.UUID(first["grant_id"]))
    persisted_lock = session.get(EditLock, uuid.UUID(lock["lock_id"]))
    assert persisted_grant is not None
    assert persisted_grant.revoked_at is None
    assert persisted_lock is not None
    assert persisted_lock.grant_id == persisted_grant.id
    active_grants = session.exec(
        select(NativeEditGrant)
        .where(NativeEditGrant.connection_id == test_connection.id)
        .where(NativeEditGrant.target_path == TARGET_PATH)
        .where(col(NativeEditGrant.revoked_at).is_(None))
    ).all()
    assert [grant.id for grant in active_grants] == [persisted_grant.id]

    heartbeat = client.post(
        f"{BASE_URL}/locks/{lock['lock_id']}/heartbeat",
        headers=operation_headers(lock),
        json={"lock_capability": lock["lock_capability"]},
    )
    assert heartbeat.status_code == 200


def test_explicit_grant_replacement_preserves_lock_and_receipt_scope(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    test_connection: Connection,
    memory_native_edit_backend: MemoryNativeEditBackend,
    session: Session,
) -> None:
    memory_native_edit_backend.interrupt_after_dispatch = True
    original = issue_grant(client, auth_headers_admin, test_connection)
    lock = acquire_lock(client, original)
    save_id, _intent = create_intent(client, lock, b"uncertain replacement")
    uncertain = upload_content(client, lock, save_id, b"uncertain replacement")
    assert uncertain.status_code == 503

    replacement = issue_grant(
        client,
        auth_headers_admin,
        test_connection,
        replace_unavailable_grant=True,
    )
    assert replacement["attached"] is False
    assert replacement["grant_id"] != original["grant_id"]
    assert replacement["account_id"] == original["account_id"]
    assert isinstance(replacement["grant_token"], str)

    original_grant = session.get(NativeEditGrant, uuid.UUID(original["grant_id"]))
    replacement_grant = session.get(NativeEditGrant, uuid.UUID(replacement["grant_id"]))
    active_lock = session.get(EditLock, uuid.UUID(lock["lock_id"]))
    assert original_grant is not None
    assert replacement_grant is not None
    assert original_grant.revoked_at is not None
    assert original_grant.revocation_reason == "replaced_unavailable_grant"
    assert replacement_grant.revoked_at is None
    assert active_lock is not None
    assert active_lock.grant_id == original_grant.id

    blocked_new_lock = client.post(
        f"{BASE_URL}/locks",
        headers=grant_headers(replacement),
        json={"destination_revision": replacement["destination_revision"]},
    )
    assert blocked_new_lock.status_code == 409
    assert blocked_new_lock.json()["detail"]["code"] == "lock_conflict"

    receipt = client.get(
        f"{BASE_URL}/publications/{save_id}",
        headers=grant_headers(replacement),
    )
    assert receipt.status_code == 200
    assert receipt.json()["state"] == "uncertain"
    assert receipt.json()["destination"]["server_scope"] == original["server_scope"]
    assert receipt.json()["destination"]["canonical_target"] == original["canonical_target"]

    old_grant_receipt = client.get(
        f"{BASE_URL}/publications/{save_id}",
        headers=grant_headers(original),
    )
    assert old_grant_receipt.status_code == 401
    assert old_grant_receipt.json()["detail"]["code"] == "grant_invalid"

    assert original["grant_token"] not in original_grant.token_hash
    assert replacement["grant_token"] not in replacement_grant.token_hash
    assert "grant_token" not in NativeEditGrant.model_fields


def test_explicit_grant_recovery_issues_new_scoped_grant_when_no_exact_match(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    auth_headers_user: dict[str, str],
    test_connection: Connection,
    session: Session,
    memory_native_edit_backend: MemoryNativeEditBackend,
    admin_user: Any,
    regular_user: Any,
) -> None:
    del memory_native_edit_backend
    original = issue_grant(client, auth_headers_admin, test_connection)
    original_id = uuid.UUID(original["grant_id"])

    scope_attempts = [
        (auth_headers_admin, f"/{TARGET_PATH}", "different-device-01", admin_user.id),
        (auth_headers_admin, "/docs/other.docx", DEVICE_ID, admin_user.id),
        (auth_headers_user, f"/{TARGET_PATH}", DEVICE_ID, regular_user.id),
    ]
    for auth_headers, path, device_id, expected_account_id in scope_attempts:
        bootstrap = client.post(
            f"{BASE_URL}/bootstrap",
            headers=auth_headers,
            json={**bootstrap_request(test_connection), "path": path},
        )
        assert bootstrap.status_code == 200
        replacement = client.post(
            f"{BASE_URL}/grants/exchange",
            json={
                "uri_token": bootstrap.json()["uri_token"],
                "device_id": device_id,
                "replace_unavailable_grant": True,
            },
        )
        assert replacement.status_code == 200
        assert replacement.json()["attached"] is False
        assert replacement.json()["grant_id"] != original["grant_id"]
        assert replacement.json()["device_id"] == device_id
        assert replacement.json()["connection_id"] == str(test_connection.id)
        assert replacement.json()["canonical_target"] == path.removeprefix("/")
        assert replacement.json()["grant_token"]
        assert replacement.json()["account_id"] == str(expected_account_id)

    original_grant = session.get(NativeEditGrant, original_id)
    assert original_grant is not None
    assert original_grant.revoked_at is None
    grants = session.exec(select(NativeEditGrant)).all()
    assert len(grants) == 4
    assert any(grant.id == original_id for grant in grants)
    for grant in grants:
        assert grant.token_hash
        assert not grant.token_hash.startswith("sng1.")


def test_explicit_grant_recovery_rechecks_account_and_destination_revision(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    test_connection: Connection,
    admin_user: Any,
    session: Session,
) -> None:
    bootstrap = client.post(
        f"{BASE_URL}/bootstrap",
        headers=auth_headers_admin,
        json=bootstrap_request(test_connection),
    )
    assert bootstrap.status_code == 200

    persisted_connection = session.get(Connection, test_connection.id)
    assert persisted_connection is not None
    persisted_connection.destination_revision += 1
    session.add(persisted_connection)
    session.commit()
    stale_destination = client.post(
        f"{BASE_URL}/grants/exchange",
        json={
            "uri_token": bootstrap.json()["uri_token"],
            "device_id": DEVICE_ID,
            "replace_unavailable_grant": True,
        },
    )
    assert stale_destination.status_code == 409
    assert stale_destination.json()["detail"]["code"] == "destination_revision_mismatch"

    current_bootstrap = client.post(
        f"{BASE_URL}/bootstrap",
        headers=auth_headers_admin,
        json=bootstrap_request(test_connection),
    )
    assert current_bootstrap.status_code == 200
    persisted_admin = session.get(type(admin_user), admin_user.id)
    assert persisted_admin is not None
    persisted_admin.token_version += 1
    session.add(persisted_admin)
    session.commit()
    revoked_account = client.post(
        f"{BASE_URL}/grants/exchange",
        json={
            "uri_token": current_bootstrap.json()["uri_token"],
            "device_id": DEVICE_ID,
            "replace_unavailable_grant": True,
        },
    )
    assert revoked_account.status_code == 401
    assert revoked_account.json()["detail"]["code"] == "grant_revoked"
    assert session.exec(select(NativeEditGrant)).all() == []


def test_explicit_grant_recovery_preserves_uri_connection_scope(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    multiple_connections: list[Connection],
    session: Session,
) -> None:
    first, second = multiple_connections[:2]
    bootstrap = client.post(
        f"{BASE_URL}/bootstrap",
        headers=auth_headers_admin,
        json=bootstrap_request(first),
    )
    assert bootstrap.status_code == 200
    exchange = client.post(
        f"{BASE_URL}/grants/exchange",
        json={
            "uri_token": bootstrap.json()["uri_token"],
            "device_id": DEVICE_ID,
            "replace_unavailable_grant": True,
        },
    )
    assert exchange.status_code == 200
    assert exchange.json()["connection_id"] == str(first.id)
    assert exchange.json()["connection_id"] != str(second.id)
    persisted = session.exec(select(NativeEditGrant)).one()
    assert persisted.connection_id == first.id
    assert persisted.destination_revision == first.destination_revision


def test_successful_publication_and_receipt_without_live_lock(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    test_connection: Connection,
    memory_native_edit_backend: MemoryNativeEditBackend,
    session: Session,
) -> None:
    grant = issue_grant(client, auth_headers_admin, test_connection)
    lock = acquire_lock(client, grant)
    persisted_lock = session.get(EditLock, uuid.UUID(lock["lock_id"]))
    assert persisted_lock is not None
    assert persisted_lock.lock_capability.startswith("sha256:")
    assert persisted_lock.lock_capability != lock["lock_capability"]
    assert lock["remote_content"]["sha256"] == hashlib.sha256(b"baseline").hexdigest()
    content = b"new document bytes"
    save_id, intent = create_intent(client, lock, content)
    assert intent["destination"]["publication_path"] == TARGET_PATH

    publication = upload_content(client, lock, save_id, content)
    assert publication.status_code == 200
    assert publication.json()["publication_certainty"] == "confirmed_published"
    assert publication.json()["receipt_available"] is True
    assert memory_native_edit_backend.published_content == content
    assert memory_native_edit_backend.last_replace is True

    duplicate = upload_content(client, lock, save_id, content)
    assert duplicate.status_code == 200
    assert duplicate.json()["reused"] is True
    assert memory_native_edit_backend.publications == 1
    _same_save_id, duplicate_intent = create_intent(client, lock, content, save_id=save_id)
    assert duplicate_intent["reused"] is True

    released = client.request(
        "DELETE",
        f"{BASE_URL}/locks/{lock['lock_id']}",
        headers=operation_headers(lock),
        json={"lock_capability": lock["lock_capability"]},
    )
    assert released.status_code == 200
    receipt = client.get(f"{BASE_URL}/publications/{save_id}", headers=grant_headers(grant))
    assert receipt.status_code == 200
    assert receipt.json()["publication_certainty"] == "confirmed_published"
    assert receipt.json()["destination"]["publication_path"] == TARGET_PATH


def test_duplicate_intent_reuses_but_reused_save_id_with_new_data_conflicts(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    test_connection: Connection,
    memory_native_edit_backend: MemoryNativeEditBackend,
) -> None:
    del memory_native_edit_backend
    grant = issue_grant(client, auth_headers_admin, test_connection)
    lock = acquire_lock(client, grant)
    save_id, first = create_intent(client, lock, b"one")
    duplicate = client.post(
        f"{BASE_URL}/publications/intents",
        headers=operation_headers(lock),
        json={
            "save_id": str(save_id),
            "destination_revision": lock["destination_revision"],
            "content_sha256": hashlib.sha256(b"one").hexdigest(),
            "content_size": 3,
            "publication_mode": "replace",
            "baseline_sha256": hashlib.sha256(b"baseline").hexdigest(),
            "remote_sha256": hashlib.sha256(b"baseline").hexdigest(),
        },
    )
    assert duplicate.status_code == 200
    assert duplicate.json()["reused"] is True
    assert duplicate.json()["destination"] == first["destination"]

    reused = client.post(
        f"{BASE_URL}/publications/intents",
        headers=operation_headers(lock),
        json={
            "save_id": str(save_id),
            "destination_revision": lock["destination_revision"],
            "content_sha256": hashlib.sha256(b"two").hexdigest(),
            "content_size": 3,
            "publication_mode": "replace",
            "baseline_sha256": hashlib.sha256(b"baseline").hexdigest(),
            "remote_sha256": hashlib.sha256(b"baseline").hexdigest(),
        },
    )
    assert reused.status_code == 409
    assert reused.json()["detail"]["code"] == "save_id_reused"


def test_remote_content_conflict_is_rejected_before_staging(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    test_connection: Connection,
    memory_native_edit_backend: MemoryNativeEditBackend,
) -> None:
    grant = issue_grant(client, auth_headers_admin, test_connection)
    lock = acquire_lock(client, grant)
    response = client.post(
        f"{BASE_URL}/publications/intents",
        headers=operation_headers(lock),
        json={
            "save_id": str(uuid.uuid4()),
            "destination_revision": lock["destination_revision"],
            "content_sha256": hashlib.sha256(b"edited").hexdigest(),
            "content_size": len(b"edited"),
            "publication_mode": "replace",
            "baseline_sha256": hashlib.sha256(b"older baseline").hexdigest(),
            "remote_sha256": hashlib.sha256(b"baseline").hexdigest(),
        },
    )
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "content_conflict"
    assert memory_native_edit_backend.publications == 0


@pytest.mark.parametrize(
    ("intent_content", "sent_content", "expected_code"),
    [
        (b"abcdf", b"abcde", "content_digest_mismatch"),
        (b"abcdef", b"abcde", "content_length_mismatch"),
        (b"abcd", b"abcde", "content_length_mismatch"),
    ],
)
def test_length_and_digest_errors_never_publish(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    test_connection: Connection,
    memory_native_edit_backend: MemoryNativeEditBackend,
    intent_content: bytes,
    sent_content: bytes,
    expected_code: str,
) -> None:
    grant = issue_grant(client, auth_headers_admin, test_connection)
    lock = acquire_lock(client, grant)
    save_id, _intent = create_intent(client, lock, intent_content)
    response = upload_content(client, lock, save_id, sent_content)
    assert response.status_code in {409, 422}
    assert response.json()["detail"]["code"] == expected_code
    assert memory_native_edit_backend.publications == 0
    receipt = client.get(f"{BASE_URL}/publications/{save_id}", headers=grant_headers(grant))
    assert receipt.json()["publication_certainty"] == "confirmed_failed"


def test_retry_lookup_does_not_replay_uncertain_publication(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    test_connection: Connection,
    memory_native_edit_backend: MemoryNativeEditBackend,
) -> None:
    memory_native_edit_backend.interrupt_after_dispatch = True
    grant = issue_grant(client, auth_headers_admin, test_connection)
    lock = acquire_lock(client, grant)
    save_id, _intent = create_intent(client, lock, b"uncertain")
    lost_reply = upload_content(client, lock, save_id, b"uncertain")
    assert lost_reply.status_code == 503
    assert lost_reply.json()["detail"]["code"] == "publication_result_unknown"
    assert memory_native_edit_backend.publications == 0

    lookup = client.get(f"{BASE_URL}/publications/{save_id}", headers=grant_headers(grant))
    assert lookup.status_code == 200
    assert lookup.json()["publication_certainty"] == "unknown"
    assert lookup.json()["receipt_available"] is False
    repeated_lookup = client.get(f"{BASE_URL}/publications/{save_id}", headers=grant_headers(grant))
    assert repeated_lookup.json()["publication_certainty"] == "unknown"
    assert memory_native_edit_backend.publications == 0
    attached_grant = issue_grant(client, auth_headers_admin, test_connection, attached=True)
    assert attached_grant["grant_id"] == grant["grant_id"]
    assert attached_grant["grant_token"] is None
    recovered = client.get(
        f"{BASE_URL}/publications/{save_id}",
        headers=grant_headers(grant),
    )
    assert recovered.status_code == 200
    assert recovered.json()["publication_certainty"] == "unknown"
    assert recovered.json()["destination"]["server_scope"] == grant["server_scope"]
    blocked = client.post(
        f"{BASE_URL}/publications/intents",
        headers=operation_headers(lock),
        json={
            "save_id": str(uuid.uuid4()),
            "destination_revision": lock["destination_revision"],
            "content_sha256": hashlib.sha256(b"newer edit").hexdigest(),
            "content_size": len(b"newer edit"),
            "publication_mode": "replace",
            "baseline_sha256": hashlib.sha256(b"baseline").hexdigest(),
            "remote_sha256": hashlib.sha256(b"baseline").hexdigest(),
        },
    )
    assert blocked.status_code == 409
    assert blocked.json()["detail"]["code"] == "publication_result_unknown"


def test_destination_change_prevents_lock_and_final_rename(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    test_connection: Connection,
    memory_native_edit_backend: MemoryNativeEditBackend,
    session: Session,
) -> None:
    grant = issue_grant(client, auth_headers_admin, test_connection)
    changed = session.get(Connection, test_connection.id)
    assert changed is not None
    changed.host = "new-server.local"
    changed.destination_revision += 1
    session.add(changed)
    session.commit()
    stale = client.post(
        f"{BASE_URL}/locks",
        headers=grant_headers(grant),
        json={"destination_revision": grant["destination_revision"]},
    )
    assert stale.status_code == 409
    assert stale.json()["detail"]["code"] == "destination_revision_mismatch"

    changed.destination_revision -= 1
    changed.host = "test-server.local"
    session.add(changed)
    session.commit()
    lock = acquire_lock(client, grant)
    save_id, _intent = create_intent(client, lock, b"fenced")
    memory_native_edit_backend.before_publish = lambda: _change_destination(session, test_connection)
    blocked = upload_content(client, lock, save_id, b"fenced")
    assert blocked.status_code == 409
    assert blocked.json()["detail"]["code"] == "destination_revision_mismatch"
    assert memory_native_edit_backend.publications == 0


def test_lock_loss_during_staging_prevents_final_rename(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    test_connection: Connection,
    memory_native_edit_backend: MemoryNativeEditBackend,
    session: Session,
) -> None:
    grant = issue_grant(client, auth_headers_admin, test_connection)
    lock = acquire_lock(client, grant)
    save_id, _intent = create_intent(client, lock, b"lost lock")

    def lose_lock() -> None:
        persisted_lock = session.get(EditLock, uuid.UUID(lock["lock_id"]))
        assert persisted_lock is not None
        session.delete(persisted_lock)
        session.commit()

    memory_native_edit_backend.before_publish = lose_lock
    blocked = upload_content(client, lock, save_id, b"lost lock")
    assert blocked.status_code == 404
    assert blocked.json()["detail"]["code"] == "lock_lost"
    assert memory_native_edit_backend.publications == 0


def _change_destination(session: Session, connection: Connection) -> None:
    changed = session.get(Connection, connection.id)
    assert changed is not None
    changed.host = "changed-during-upload.local"
    changed.destination_revision += 1
    session.add(changed)
    session.commit()


def test_missing_original_uses_create_only_and_never_overwrites_collision(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    test_connection: Connection,
    memory_native_edit_backend: MemoryNativeEditBackend,
) -> None:
    memory_native_edit_backend.remote_file_exists = False
    grant = issue_grant(client, auth_headers_admin, test_connection)
    lock = acquire_lock(client, grant)
    assert lock["remote_content"]["state"] == "missing"
    content = b"restore missing original"
    save_id, _intent = create_intent(client, lock, content, mode="create_if_missing")
    memory_native_edit_backend.conflict_after_dispatch = True
    collision = upload_content(client, lock, save_id, content)
    assert collision.status_code == 409
    assert collision.json()["detail"]["code"] == "destination_conflict"
    assert memory_native_edit_backend.last_destination == TARGET_PATH
    assert memory_native_edit_backend.last_replace is False

    receipt = client.get(f"{BASE_URL}/publications/{save_id}", headers=grant_headers(grant))
    assert receipt.json()["publication_certainty"] == "confirmed_failed"
    assert receipt.json()["destination"]["publication_path"] == TARGET_PATH


def test_save_as_copy_reserves_unique_create_only_sibling(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    test_connection: Connection,
    memory_native_edit_backend: MemoryNativeEditBackend,
) -> None:
    grant = issue_grant(client, auth_headers_admin, test_connection)
    lock = acquire_lock(client, grant)
    content = b"copy"
    save_id, intent = create_intent(client, lock, content, mode="save_as_copy")
    assert intent["destination"]["publication_path"] == "docs/report (conflict copy).docx"
    publication = upload_content(client, lock, save_id, content)
    assert publication.status_code == 200
    assert memory_native_edit_backend.last_replace is False
    assert memory_native_edit_backend.last_destination == "docs/report (conflict copy).docx"


def test_rollback_blocks_new_publication_but_preserves_existing_receipt_lookup(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    test_connection: Connection,
    memory_native_edit_backend: MemoryNativeEditBackend,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    grant = issue_grant(client, auth_headers_admin, test_connection)
    lock = acquire_lock(client, grant)
    save_id, _intent = create_intent(client, lock, b"rollback")
    monkeypatch.setenv(NATIVE_EDIT_SERVER_PUBLICATION_SWITCH, "off")

    blocked = upload_content(client, lock, save_id, b"rollback")
    assert blocked.status_code == 503
    assert blocked.json()["detail"]["code"] == "new_publications_disabled"
    assert memory_native_edit_backend.publications == 0
    receipt = client.get(f"{BASE_URL}/publications/{save_id}", headers=grant_headers(grant))
    assert receipt.status_code == 200
    assert receipt.json()["state"] == "ready"
    assert receipt.json()["publication_certainty"] == "not_dispatched"
    assert receipt.json()["receipt_available"] is False

    another = client.post(
        f"{BASE_URL}/publications/intents",
        headers=operation_headers(lock),
        json={
            "save_id": str(uuid.uuid4()),
            "destination_revision": lock["destination_revision"],
            "content_sha256": hashlib.sha256(b"next").hexdigest(),
            "content_size": 4,
            "publication_mode": "replace",
        },
    )
    assert another.status_code == 503


def test_unsupported_protected_publication_has_no_fallback(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    test_connection: Connection,
    memory_native_edit_backend: MemoryNativeEditBackend,
) -> None:
    memory_native_edit_backend.unsupported_after_dispatch = True
    grant = issue_grant(client, auth_headers_admin, test_connection)
    lock = acquire_lock(client, grant)
    save_id, _intent = create_intent(client, lock, b"unsupported")
    unsupported = upload_content(client, lock, save_id, b"unsupported")
    assert unsupported.status_code == 501
    assert unsupported.json()["detail"]["code"] == "protected_publication_unsupported"
    assert memory_native_edit_backend.publications == 0
    receipt = client.get(f"{BASE_URL}/publications/{save_id}", headers=grant_headers(grant))
    assert receipt.json()["publication_certainty"] == "confirmed_failed"


def test_destination_revision_updates_only_for_smb_destination_changes(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    test_connection: Connection,
) -> None:
    original_revision = test_connection.destination_revision
    renamed = client.put(
        f"/api/connections/{test_connection.id}",
        headers=auth_headers_admin,
        json={"name": "Display label only"},
    )
    assert renamed.status_code == 200
    assert renamed.json()["destination_revision"] == original_revision

    with patch("app.api.connections._test_connection_details", new_callable=AsyncMock, return_value=1):
        moved = client.put(
            f"/api/connections/{test_connection.id}",
            headers=auth_headers_admin,
            json={"host": "moved-server.local"},
        )
    assert moved.status_code == 200
    assert moved.json()["destination_revision"] == original_revision + 1


def test_save_records_keep_exact_destination_digest_and_size(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    test_connection: Connection,
    memory_native_edit_backend: MemoryNativeEditBackend,
    session: Session,
) -> None:
    del memory_native_edit_backend
    grant = issue_grant(client, auth_headers_admin, test_connection)
    lock = acquire_lock(client, grant)
    content = b"exact receipt"
    save_id, _intent = create_intent(client, lock, content)
    publication = upload_content(client, lock, save_id, content)
    assert publication.status_code == 200

    intent = session.get(NativeEditSaveIntent, save_id)
    receipt = session.exec(select(NativeEditPublicationReceipt).where(NativeEditPublicationReceipt.save_id == save_id)).one()
    assert intent is not None
    assert intent.destination_host == test_connection.host
    assert intent.destination_path == TARGET_PATH
    assert intent.content_sha256 == hashlib.sha256(content).hexdigest()
    assert intent.content_size == len(content)
    assert receipt.destination_path == intent.destination_path
    assert receipt.content_sha256 == intent.content_sha256
    assert receipt.content_size == intent.content_size


def test_native_edit_migration_adds_fences_and_durable_tables(tmp_path) -> None:
    engine = create_engine(f"sqlite:///{tmp_path / 'native-edit-upgrade.db'}")
    try:
        with engine.begin() as connection:
            connection.execute(text("CREATE TABLE connection (id CHAR(32) PRIMARY KEY, host VARCHAR NOT NULL, share_name VARCHAR)"))
            connection.execute(text("CREATE TABLE edit_locks (id CHAR(32) PRIMARY KEY, connection_id CHAR(32), file_path VARCHAR)"))
            _apply_native_edit_contract_migration(connection)
            _apply_native_edit_contract_migration(connection)
            inspector = inspect(connection)
            assert "destination_revision" in {column["name"] for column in inspector.get_columns("connection")}
            lock_columns = {column["name"] for column in inspector.get_columns("edit_locks")}
            assert {"grant_id", "destination_revision"} <= lock_columns
            assert {
                "native_edit_grants",
                "native_edit_save_intents",
                "native_edit_publication_receipts",
            } <= set(inspector.get_table_names())
            grant_indexes = {index["name"]: index for index in inspector.get_indexes("native_edit_grants")}
            assert grant_indexes["uq_native_edit_grants_active_target_session"]["unique"]
    finally:
        engine.dispose()


def test_restart_confirms_interrupted_staging_as_not_published(session: Session) -> None:
    save_id = uuid.uuid4()
    intent = NativeEditSaveIntent(
        save_id=save_id,
        grant_id=uuid.uuid4(),
        user_id=uuid.uuid4(),
        device_id=DEVICE_ID,
        server_scope="server",
        connection_id=uuid.uuid4(),
        destination_revision=1,
        destination_host="server.local",
        destination_port=445,
        destination_share="share",
        target_path=TARGET_PATH,
        destination_path=TARGET_PATH,
        publication_mode="replace",
        content_sha256=hashlib.sha256(b"interrupted").hexdigest(),
        content_size=len(b"interrupted"),
        lock_id=uuid.uuid4(),
        operation_id="operation",
        request_fingerprint="f" * 64,
        state="streaming",
    )
    session.add(intent)
    session.commit()

    assert recover_interrupted_native_edit_saves(session) == 1
    session.refresh(intent)
    receipt = session.exec(select(NativeEditPublicationReceipt).where(NativeEditPublicationReceipt.save_id == save_id)).one()
    assert intent.state == "failed"
    assert receipt.outcome == "failed"
    assert receipt.failure_code == "staging_interrupted"


def test_companion_version_check_accepts_major_upgrade_and_post_minimum_betas() -> None:
    from app.core.native_edit_contract import companion_supports_native_edit

    assert companion_supports_native_edit("3.0.22") is True
    assert companion_supports_native_edit("3.0.23-beta.1") is True
    assert companion_supports_native_edit("4.0.0") is True
    assert companion_supports_native_edit("4.0.0-beta.1") is True
    assert companion_supports_native_edit("3.0.22-rc.1") is False
    assert companion_supports_native_edit("3.0.21") is False


def test_synchronous_smb_busy_rejection_is_retryable_not_uncertain(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    test_connection: Connection,
    memory_native_edit_backend: MemoryNativeEditBackend,
    session: Session,
) -> None:
    grant = issue_grant(client, auth_headers_admin, test_connection)
    lock = acquire_lock(client, grant)
    content = b"retryable sharing violation"
    save_id, _intent = create_intent(client, lock, content)

    async def reject_busy(*_args: Any, before_publish: Any, **_kwargs: Any) -> int:
        await before_publish()
        raise SMBNativeEditPublicationRejected(
            "file is busy",
            code="smb_temporarily_busy",
            retryable=True,
        )

    memory_native_edit_backend.stage_and_publish_native_edit_from_stream = reject_busy  # type: ignore[method-assign]
    failed = upload_content(client, lock, save_id, content)
    assert failed.status_code == 503
    assert failed.json()["detail"]["code"] == "smb_temporarily_busy"
    assert failed.json()["detail"]["recoverable"] is True
    assert failed.json()["detail"]["mutation_uncertain"] is False

    intent = session.get(NativeEditSaveIntent, save_id)
    assert intent is not None
    assert intent.state == "failed"
    assert intent.failure_retryable is True

    # A subsequent save ID is not blocked because the rejection was conclusive.
    next_save_id = uuid.uuid4()
    next_intent = client.post(
        f"{BASE_URL}/publications/intents",
        json={
            "save_id": str(next_save_id),
            "destination_revision": lock["destination_revision"],
            "content_sha256": hashlib.sha256(content).hexdigest(),
            "content_size": len(content),
            "publication_mode": "replace",
            "baseline_sha256": lock["remote_content"]["sha256"],
            "remote_sha256": lock["remote_content"]["sha256"],
        },
        headers=operation_headers(lock),
    )
    assert next_intent.status_code == 200


def test_prepublish_recheck_rejects_lock_loss_during_smb_probe_and_restores_deleted_file(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    test_connection: Connection,
    memory_native_edit_backend: MemoryNativeEditBackend,
    session: Session,
) -> None:
    grant = issue_grant(client, auth_headers_admin, test_connection)
    lock = acquire_lock(client, grant)
    content = b"restored after deletion"
    save_id, _intent = create_intent(client, lock, content)

    async def missing_during_continuous_lock(_path: str) -> None:
        raise FileNotFoundError("deleted by direct client")

    memory_native_edit_backend.check_write_access = missing_during_continuous_lock  # type: ignore[method-assign]
    restored = upload_content(client, lock, save_id, content)
    assert restored.status_code == 200
    assert memory_native_edit_backend.published_content == content

    # Now simulate lock removal during the SMB write-access probe.
    next_content = b"must fail when lock disappears"
    next_save_id = uuid.uuid4()
    updated_digest = hashlib.sha256(content).hexdigest()
    next_intent = client.post(
        f"{BASE_URL}/publications/intents",
        headers=operation_headers(lock),
        json={
            "save_id": str(next_save_id),
            "destination_revision": lock["destination_revision"],
            "content_sha256": hashlib.sha256(next_content).hexdigest(),
            "content_size": len(next_content),
            "publication_mode": "replace",
            "baseline_sha256": updated_digest,
            "remote_sha256": updated_digest,
        },
    )
    assert next_intent.status_code == 200, next_intent.text

    async def delete_lock_during_probe(_path: str) -> None:
        active_lock = session.get(EditLock, uuid.UUID(lock["lock_id"]))
        if active_lock is not None:
            session.delete(active_lock)
            session.commit()

    memory_native_edit_backend.check_write_access = delete_lock_during_probe  # type: ignore[method-assign]
    rejected = upload_content(client, lock, next_save_id, next_content)
    assert rejected.status_code == 404
    assert rejected.json()["detail"]["code"] == "lock_lost"
    assert memory_native_edit_backend.publications == 1


def test_lockless_save_as_copy_succeeds_while_another_user_holds_edit_lock(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    test_connection: Connection,
    memory_native_edit_backend: MemoryNativeEditBackend,
    session: Session,
) -> None:
    grant = issue_grant(client, auth_headers_admin, test_connection)
    competing_lock = EditLock(
        file_path=TARGET_PATH,
        connection_id=test_connection.id,
        locked_by="other-user",
        operation_id="other-op",
        lock_capability="other-cap",
    )
    session.add(competing_lock)
    session.commit()

    content = b"conflict copy while locked"
    save_id = uuid.uuid4()
    intent = client.post(
        f"{BASE_URL}/publications/save-as-copy/intents",
        json={
            "save_id": str(save_id),
            "destination_revision": grant["destination_revision"],
            "content_sha256": hashlib.sha256(content).hexdigest(),
            "content_size": len(content),
            "publication_mode": "save_as_copy",
        },
        headers=grant_headers(grant),
    )
    assert intent.status_code == 200
    assert intent.json()["destination"]["publication_path"] == "docs/report (conflict copy).docx"

    upload = client.put(
        f"{BASE_URL}/publications/save-as-copy/{save_id}/content",
        content=content,
        headers={
            **grant_headers(grant),
            "Content-Type": "application/octet-stream",
            "Content-Length": str(len(content)),
        },
    )
    assert upload.status_code == 200
    assert upload.json()["state"] == "published"
    assert memory_native_edit_backend.last_destination == "docs/report (conflict copy).docx"
    assert memory_native_edit_backend.last_replace is False


def test_renew_lock_returns_lock_lost_if_lock_deleted_during_reconciliation(
    client: TestClient,
    auth_headers_admin: dict[str, str],
    test_connection: Connection,
    memory_native_edit_backend: MemoryNativeEditBackend,
    session: Session,
) -> None:
    grant = issue_grant(client, auth_headers_admin, test_connection)
    lock = acquire_lock(client, grant)

    async def delete_during_read(path: str) -> AsyncIterator[bytes]:
        del path
        active = session.get(EditLock, uuid.UUID(lock["lock_id"]))
        if active is not None:
            session.delete(active)
            session.commit()
        yield memory_native_edit_backend.content

    memory_native_edit_backend.read_file = delete_during_read  # type: ignore[method-assign]
    renew = client.post(f"{BASE_URL}/locks/{lock['lock_id']}/renew", headers=grant_headers(grant))
    assert renew.status_code == 404
    assert renew.json()["detail"]["code"] == "lock_lost"
