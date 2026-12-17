"""Contract and integration tests for backend SMB cross-backend streaming transfers and verified deletion."""

from __future__ import annotations

import asyncio
import json
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session
from starlette.websockets import WebSocketDisconnect

from app.core.cross_backend_transfer_contract import (
    MAX_ACTIVE_TRANSFERS_PER_SHARE,
    MAX_BINARY_BLOCK_BYTES,
    MAX_CONTROL_MESSAGE_BYTES,
    SOURCE_FINGERPRINT_HEADER,
    format_smb_source_fingerprint,
    parse_smb_source_fingerprint,
    parse_start_message,
)
from app.models.connection import Connection, ConnectionAccessMode
from app.models.file import FileInfo, FileType
from app.models.oidc import (
    OidcBrowserSession,
    OidcBrowserSessionStatus,
    OidcIdentity,
    OidcProviderConfiguration,
    SignInMode,
)
from app.models.system_settings import SystemSetting
from app.models.user import User
from app.services.cross_backend_transfer import (
    TransferTicketStore,
    build_share_concurrency_key,
    normalize_origin,
    transfer_ticket_store,
)
from app.services.system_settings import NETWORK_PUBLIC_URL_KEY
from app.storage.smb import SMBBackend
from app.storage.smb_errors import (
    SMBConnectionRetired,
    SMBMutationUncertain,
    SMBNotARegularFileError,
    SMBSourceChangedError,
    SMBTransferStageError,
)

SHARED_ROOT = Path(__file__).resolve().parents[2] / "shared" / "cross-backend-transfer"
ALLOWED_ORIGIN = "http://testserver"


@pytest.fixture(autouse=True)
def _reset_transfer_tickets() -> None:
    transfer_ticket_store.reset()
    yield
    transfer_ticket_store.reset()


def _issue_ticket(
    client: TestClient,
    connection_id: uuid.UUID,
    headers: dict[str, str],
    *,
    origin: str | None = ALLOWED_ORIGIN,
) -> Any:
    req_headers = dict(headers)
    if origin is not None:
        req_headers["Origin"] = origin
    return client.post(f"/api/browse/{connection_id}/transfer-ws/v1/ticket", headers=req_headers)


class _FakeTransferSMBBackend:
    """Controllable SMBBackend double that exercises the real staging/commit callbacks."""

    def __init__(self, **kwargs: Any) -> None:
        self.files: dict[str, bytes] = {}
        self.stage_open_error: Exception | None = None
        self.write_error_after_blocks: tuple[int, Exception] | None = None
        self.commit_error: Exception | None = None
        self.before_commit_hook: Any = None
        self.committed_paths: list[str] = []
        self.stage_discarded: list[str] = []
        self.write_blocks_seen: list[bytes] = []
        self.removed_verified: list[tuple[str, str]] = []
        self.remove_verified_error: Exception | None = None

    async def connect(self) -> None:
        return None

    async def disconnect(self) -> None:
        return None

    async def get_file_info(self, path: str) -> FileInfo:
        if path not in self.files:
            raise FileNotFoundError(path)
        return FileInfo(
            name=path.rsplit("/", 1)[-1],
            path=path,
            type=FileType.FILE,
            size=len(self.files[path]),
            modified_at=datetime(2026, 1, 1, tzinfo=timezone.utc),
        )

    async def stage_and_commit_new_file_from_stream(
        self,
        path: str,
        stream: Any,
        *,
        before_commit: Any,
        on_stage_ready: Any = None,
        on_block_written: Any = None,
        source_mtime: datetime | None = None,
        overwrite: bool = False,
    ) -> int:
        if self.stage_open_error is not None:
            raise self.stage_open_error

        buf = bytearray()
        committed = False
        try:
            if on_stage_ready is not None:
                await on_stage_ready()
            block_index = 0
            async for chunk in stream:
                block_index += 1
                if self.write_error_after_blocks is not None:
                    fail_at, error = self.write_error_after_blocks
                    if block_index >= fail_at:
                        raise error
                self.write_blocks_seen.append(chunk)
                buf.extend(chunk)
                if on_block_written is not None:
                    await on_block_written(len(buf))

            if self.before_commit_hook is not None:
                self.before_commit_hook()

            final_overwrite = await before_commit()
            commit_with_replace = overwrite if final_overwrite is None else final_overwrite
            if self.commit_error is not None:
                raise self.commit_error
            if path in self.files and not commit_with_replace:
                raise FileExistsError(path)
            self.files[path] = bytes(buf)
            self.committed_paths.append(path)
            committed = True
            return len(buf)
        finally:
            if not committed:
                self.stage_discarded.append(path)

    async def remove_verified_file(self, path: str, expected_fingerprint: str) -> None:
        parse_smb_source_fingerprint(expected_fingerprint)
        if self.remove_verified_error is not None:
            raise self.remove_verified_error
        self.removed_verified.append((path, expected_fingerprint))


def test_shared_contract_and_fixtures_load() -> None:
    contract = json.loads((SHARED_ROOT / "contract.json").read_text(encoding="utf-8"))
    fixtures = json.loads((SHARED_ROOT / "fixtures.json").read_text(encoding="utf-8"))
    assert contract["limits"]["max_binary_block_bytes"] == MAX_BINARY_BLOCK_BYTES == 1_048_576
    assert contract["limits"]["max_control_message_bytes"] == MAX_CONTROL_MESSAGE_BYTES == 16_384
    assert contract["headers"]["source_fingerprint"] == SOURCE_FINGERPRINT_HEADER

    over_4gib = next(c for c in fixtures["protocol_cases"] if c["id"] == "over_4gib_size_metadata")
    parsed = parse_start_message(
        json.dumps({"type": "start", "path": "big.bin", "expected_size": over_4gib["expected_size"]})
    )
    assert getattr(parsed, "expected_size") == 4294967313

    imprecise = next(c for c in fixtures["protocol_cases"] if c["id"] == "imprecise_expected_size_rejected")
    for bad in imprecise["invalid_expected_sizes"]:
        with pytest.raises(ValueError):
            parse_start_message(json.dumps({"type": "start", "path": "a.bin", "expected_size": bad}))


def test_ticket_origin_auth_readonly_and_concurrency_cap(
    client: TestClient,
    session: Session,
    test_connection: Connection,
    auth_headers_admin: dict[str, str],
) -> None:
    # Missing Origin is rejected.
    missing_origin = _issue_ticket(client, test_connection.id, auth_headers_admin, origin=None)
    assert missing_origin.status_code == 403

    # Disallowed Origin is rejected.
    evil_origin = _issue_ticket(client, test_connection.id, auth_headers_admin, origin="https://evil.example")
    assert evil_origin.status_code == 403

    # Read-only connection is rejected.
    test_connection.access_mode = ConnectionAccessMode.READ_ONLY
    session.add(test_connection)
    session.commit()
    readonly_resp = _issue_ticket(client, test_connection.id, auth_headers_admin)
    assert readonly_resp.status_code == 403
    test_connection.access_mode = ConnectionAccessMode.READ_WRITE
    session.add(test_connection)
    session.commit()

    # Configured public_url enforces exact origin match.
    setting = SystemSetting(key=NETWORK_PUBLIC_URL_KEY, value="https://files.example.com")
    session.add(setting)
    session.commit()
    try:
        assert _issue_ticket(client, test_connection.id, auth_headers_admin, origin="http://testserver").status_code == 403
        ok = _issue_ticket(client, test_connection.id, auth_headers_admin, origin="https://files.example.com")
        assert ok.status_code == 200
    finally:
        session.delete(setting)
        session.commit()
        transfer_ticket_store.reset()

    # Concurrency cap admits MAX_ACTIVE_TRANSFERS_PER_SHARE then returns 503.
    issued: list[str] = []
    for _ in range(MAX_ACTIVE_TRANSFERS_PER_SHARE):
        resp = _issue_ticket(client, test_connection.id, auth_headers_admin)
        assert resp.status_code == 200
        issued.append(resp.json()["ticket"])
    overflow = _issue_ticket(client, test_connection.id, auth_headers_admin)
    assert overflow.status_code == 503
    assert overflow.headers.get("retry-after") == "2"
    assert overflow.json()["detail"]["code"] == "transfer_concurrency_limit"

    # Consuming and releasing a ticket frees a concurrency slot.
    consumed = transfer_ticket_store.consume_ticket(
        issued[0], connection_id=test_connection.id, origin=normalize_origin(ALLOWED_ORIGIN) or ""
    )
    assert consumed is not None
    # Single-use: second consume fails.
    assert (
        transfer_ticket_store.consume_ticket(
            issued[0], connection_id=test_connection.id, origin=normalize_origin(ALLOWED_ORIGIN) or ""
        )
        is None
    )
    _, release = consumed
    release()
    assert _issue_ticket(client, test_connection.id, auth_headers_admin).status_code == 200


def test_ticket_expiry_rejects_handshake() -> None:
    now = [100.0]
    store = TransferTicketStore(ticket_ttl_seconds=30.0, clock=lambda: now[0])
    conn = Connection(
        id=uuid.uuid4(),
        name="demo",
        host="smb.local",
        port=445,
        share_name="share",
        username="u",
        password_encrypted="x",
    )
    user = User(id=uuid.uuid4(), username="alice", password_hash="x", is_active=True, token_version=1)
    from app.core.security import BrowserAuthentication

    ticket = store.issue_ticket(
        origin="https://app.example",
        connection=conn,
        authentication=BrowserAuthentication(user=user, token_version_current=True),
    )
    now[0] += 31.0
    assert store.consume_ticket(ticket.ticket_id, connection_id=conn.id, origin="https://app.example") is None


def test_ws_rejects_bad_origin_and_ticket_before_accept(
    client: TestClient,
    test_connection: Connection,
    auth_headers_admin: dict[str, str],
) -> None:
    ticket = _issue_ticket(client, test_connection.id, auth_headers_admin).json()["ticket"]

    # Wrong origin rejected before accept.
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect(
            f"/api/browse/{test_connection.id}/transfer-ws/v1?ticket={ticket}",
            headers={"Origin": "https://other.example"},
        ):
            pass

    # Missing ticket rejected before accept.
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect(
            f"/api/browse/{test_connection.id}/transfer-ws/v1",
            headers={"Origin": ALLOWED_ORIGIN},
        ):
            pass


def test_ws_zero_byte_and_multiblock_transfers(
    client: TestClient,
    test_connection: Connection,
    auth_headers_admin: dict[str, str],
) -> None:
    fake_backend = _FakeTransferSMBBackend()
    with patch("app.api.browser.SMBBackend", return_value=fake_backend):
        # Zero-byte file.
        ticket = _issue_ticket(client, test_connection.id, auth_headers_admin).json()["ticket"]
        with client.websocket_connect(
            f"/api/browse/{test_connection.id}/transfer-ws/v1?ticket={ticket}",
            headers={"Origin": ALLOWED_ORIGIN},
        ) as ws:
            ws.send_json({"type": "start", "path": "empty.txt", "expected_size": 0, "target_resolution_policy": "ask"})
            assert ws.receive_json() == {"type": "ready", "max_block_size": MAX_BINARY_BLOCK_BYTES}
            ws.send_json({"type": "finish", "bytes_sent": 0})
            terminal = ws.receive_json()
            assert terminal["type"] == "result"
            assert terminal["result"] == {
                "status": "completed",
                "replaced": False,
                "effects": {"source": "unchanged", "destination": "mutated"},
            }
        assert fake_backend.files["empty.txt"] == b""

        # Multi-block file with acks.
        ticket2 = _issue_ticket(client, test_connection.id, auth_headers_admin).json()["ticket"]
        with client.websocket_connect(
            f"/api/browse/{test_connection.id}/transfer-ws/v1?ticket={ticket2}",
            headers={"Origin": ALLOWED_ORIGIN},
        ) as ws:
            ws.send_json(
                {
                    "type": "start",
                    "path": "docs/hello.txt",
                    "expected_size": 11,
                    "source_modified_at": "2026-09-07T12:00:00Z",
                    "target_resolution_policy": "ask",
                }
            )
            assert ws.receive_json() == {"type": "ready", "max_block_size": MAX_BINARY_BLOCK_BYTES}
            ws.send_bytes(b"hello ")
            assert ws.receive_json() == {"type": "ack", "bytes_received": 6}
            ws.send_bytes(b"world")
            assert ws.receive_json() == {"type": "ack", "bytes_received": 11}
            ws.send_json({"type": "finish", "bytes_sent": 11})
            terminal = ws.receive_json()
            assert terminal["result"]["status"] == "completed"
        assert fake_backend.files["docs/hello.txt"] == b"hello world"


def test_ws_premature_disconnect_after_last_byte_never_commits(
    client: TestClient,
    test_connection: Connection,
    auth_headers_admin: dict[str, str],
) -> None:
    fake_backend = _FakeTransferSMBBackend()
    with patch("app.api.browser.SMBBackend", return_value=fake_backend):
        ticket = _issue_ticket(client, test_connection.id, auth_headers_admin).json()["ticket"]
        with client.websocket_connect(
            f"/api/browse/{test_connection.id}/transfer-ws/v1?ticket={ticket}",
            headers={"Origin": ALLOWED_ORIGIN},
        ) as ws:
            ws.send_json({"type": "start", "path": "never.txt", "expected_size": 5})
            assert ws.receive_json()["type"] == "ready"
            ws.send_bytes(b"12345")
            assert ws.receive_json() == {"type": "ack", "bytes_received": 5}
            # Close without sending finish!
        assert "never.txt" not in fake_backend.files
        assert "never.txt" in fake_backend.stage_discarded


def test_ws_protocol_errors_and_conflict_at_publication(
    client: TestClient,
    test_connection: Connection,
    auth_headers_admin: dict[str, str],
) -> None:
    fake_backend = _FakeTransferSMBBackend()
    with patch("app.api.browser.SMBBackend", return_value=fake_backend):
        # Binary frame before start.
        ticket = _issue_ticket(client, test_connection.id, auth_headers_admin).json()["ticket"]
        with client.websocket_connect(
            f"/api/browse/{test_connection.id}/transfer-ws/v1?ticket={ticket}",
            headers={"Origin": ALLOWED_ORIGIN},
        ) as ws:
            ws.send_bytes(b"oops")
            terminal = ws.receive_json()
            assert terminal["result"]["status"] == "failed"
            assert terminal["category"] == "protocol_error"

        # Empty binary block rejected.
        ticket2 = _issue_ticket(client, test_connection.id, auth_headers_admin).json()["ticket"]
        with client.websocket_connect(
            f"/api/browse/{test_connection.id}/transfer-ws/v1?ticket={ticket2}",
            headers={"Origin": ALLOWED_ORIGIN},
        ) as ws:
            ws.send_json({"type": "start", "path": "empty-block.txt", "expected_size": 5})
            assert ws.receive_json()["type"] == "ready"
            ws.send_bytes(b"")
            terminal = ws.receive_json()
            assert terminal["result"]["status"] == "failed"
            assert terminal["category"] == "protocol_error"
        assert "empty-block.txt" in fake_backend.stage_discarded

        # Oversized control message rejected.
        ticket3 = _issue_ticket(client, test_connection.id, auth_headers_admin).json()["ticket"]
        with client.websocket_connect(
            f"/api/browse/{test_connection.id}/transfer-ws/v1?ticket={ticket3}",
            headers={"Origin": ALLOWED_ORIGIN},
        ) as ws:
            ws.send_text("x" * (MAX_CONTROL_MESSAGE_BYTES + 1))
            terminal = ws.receive_json()
            assert terminal["result"]["status"] == "failed"
            assert terminal["category"] == "protocol_error"

        # Target appears before commit -> conflict (409) and stage discarded.
        fake_backend.before_commit_hook = lambda: fake_backend.files.__setitem__("raced.txt", b"existing")
        ticket4 = _issue_ticket(client, test_connection.id, auth_headers_admin).json()["ticket"]
        with client.websocket_connect(
            f"/api/browse/{test_connection.id}/transfer-ws/v1?ticket={ticket4}",
            headers={"Origin": ALLOWED_ORIGIN},
        ) as ws:
            ws.send_json({"type": "start", "path": "raced.txt", "expected_size": 3, "target_resolution_policy": "ask"})
            assert ws.receive_json()["type"] == "ready"
            ws.send_bytes(b"new")
            assert ws.receive_json() == {"type": "ack", "bytes_received": 3}
            ws.send_json({"type": "finish", "bytes_sent": 3})
            terminal = ws.receive_json()
            assert terminal["http_status"] == 409
            assert terminal["result"]["error"]["code"] == "conflict"
            assert fake_backend.files["raced.txt"] == b"existing"
        assert "raced.txt" in fake_backend.stage_discarded


def test_ws_smb_commit_uncertain_vs_stage_error_vs_connection_retired(
    client: TestClient,
    test_connection: Connection,
    auth_headers_admin: dict[str, str],
) -> None:
    # Pre-commit stage-open uncertainty -> failed with destination unchanged.
    stage_err_backend = _FakeTransferSMBBackend()
    stage_err_backend.stage_open_error = SMBTransferStageError("stage open lost confirmation")
    with patch("app.api.browser.SMBBackend", return_value=stage_err_backend):
        ticket = _issue_ticket(client, test_connection.id, auth_headers_admin).json()["ticket"]
        with client.websocket_connect(
            f"/api/browse/{test_connection.id}/transfer-ws/v1?ticket={ticket}",
            headers={"Origin": ALLOWED_ORIGIN},
        ) as ws:
            ws.send_json({"type": "start", "path": "a.txt", "expected_size": 3})
            terminal = ws.receive_json()
            assert terminal["result"]["status"] == "failed"
            assert terminal["result"]["effects"] == {"source": "unchanged", "destination": "unchanged"}
            assert terminal["retryable"] is False

    # Commit-phase SMBMutationUncertain -> outcome_unknown with destination unknown.
    commit_uncertain_backend = _FakeTransferSMBBackend()
    commit_uncertain_backend.commit_error = SMBMutationUncertain()
    with patch("app.api.browser.SMBBackend", return_value=commit_uncertain_backend):
        ticket = _issue_ticket(client, test_connection.id, auth_headers_admin).json()["ticket"]
        with client.websocket_connect(
            f"/api/browse/{test_connection.id}/transfer-ws/v1?ticket={ticket}",
            headers={"Origin": ALLOWED_ORIGIN},
        ) as ws:
            ws.send_json({"type": "start", "path": "b.txt", "expected_size": 3})
            assert ws.receive_json()["type"] == "ready"
            ws.send_bytes(b"abc")
            assert ws.receive_json() == {"type": "ack", "bytes_received": 3}
            ws.send_json({"type": "finish", "bytes_sent": 3})
            terminal = ws.receive_json()
            assert terminal["result"] == {
                "status": "outcome_unknown",
                "replaced": False,
                "effects": {"source": "unchanged", "destination": "unknown"},
            }

    # Writer SMBConnectionRetired mid-stream -> retryable failed result delivered without hanging sender.
    retired_backend = _FakeTransferSMBBackend()
    retired_backend.write_error_after_blocks = (1, SMBConnectionRetired("retired"))
    with patch("app.api.browser.SMBBackend", return_value=retired_backend):
        ticket = _issue_ticket(client, test_connection.id, auth_headers_admin).json()["ticket"]
        with client.websocket_connect(
            f"/api/browse/{test_connection.id}/transfer-ws/v1?ticket={ticket}",
            headers={"Origin": ALLOWED_ORIGIN},
        ) as ws:
            ws.send_json({"type": "start", "path": "c.txt", "expected_size": 6})
            assert ws.receive_json()["type"] == "ready"
            ws.send_bytes(b"abc")
            terminal = ws.receive_json()
            assert terminal["type"] == "result"
            assert terminal["result"]["status"] == "failed"
            assert terminal["result"]["effects"] == {"source": "unchanged", "destination": "unchanged"}
            assert terminal["retryable"] is True
            assert terminal["category"] == "destination_busy"


def test_ws_mid_transfer_revocation_and_oidc_session_lifecycle(
    client: TestClient,
    session: Session,
    test_connection: Connection,
    admin_user: User,
    auth_headers_admin: dict[str, str],
) -> None:
    # 1. Token version bumped mid-transfer -> rejected at before_commit, stage discarded.
    fake_backend = _FakeTransferSMBBackend()

    def revoke_user() -> None:
        admin_user.token_version += 1
        session.add(admin_user)
        session.commit()

    fake_backend.before_commit_hook = revoke_user
    with patch("app.api.browser.SMBBackend", return_value=fake_backend):
        ticket = _issue_ticket(client, test_connection.id, auth_headers_admin).json()["ticket"]
        with client.websocket_connect(
            f"/api/browse/{test_connection.id}/transfer-ws/v1?ticket={ticket}",
            headers={"Origin": ALLOWED_ORIGIN},
        ) as ws:
            ws.send_json({"type": "start", "path": "revoked.txt", "expected_size": 3})
            assert ws.receive_json()["type"] == "ready"
            ws.send_bytes(b"abc")
            assert ws.receive_json() == {"type": "ack", "bytes_received": 3}
            ws.send_json({"type": "finish", "bytes_sent": 3})
            terminal = ws.receive_json()
            assert terminal["http_status"] == 401
            assert terminal["category"] == "auth_failed"
            assert "revoked.txt" not in fake_backend.files
            assert "revoked.txt" in fake_backend.stage_discarded

    # 2. Valid OIDC browser session remains authorized across access-token expiry (no JWT exp re-check),
    # and revoking the OIDC session mid-transfer blocks commit.
    now = datetime.now(timezone.utc)
    oidc_config = OidcProviderConfiguration(
        id=1,
        sign_in_mode=SignInMode.OIDC_OR_PASSWORD,
        display_name="Example IdP",
        issuer_url="https://idp.example.com",
        client_id="sambee",
        encrypted_client_secret="enc",
    )
    session.add(oidc_config)
    session.commit()
    oidc_identity = OidcIdentity(
        user_id=admin_user.id,
        issuer=oidc_config.issuer_url,
        subject="sub-123",
    )
    session.add(oidc_identity)
    oidc_session = OidcBrowserSession(
        user_id=admin_user.id,
        user_token_version=admin_user.token_version,
        provider_configuration_id=oidc_config.id,
        configuration_revision=oidc_config.session_validation_revision,
        identity_mapping_revision=oidc_config.identity_mapping_revision,
        issuer=oidc_config.issuer_url,
        subject="sub-123",
        secret_hash="hash-123",
        encrypted_refresh_token="enc",
        status=OidcBrowserSessionStatus.ACTIVE,
        authenticated_at=now,
        absolute_expires_at=now + timedelta(days=1),
    )
    session.add(oidc_session)
    session.commit()

    from app.core.security import BrowserAuthentication

    ticket_obj = transfer_ticket_store.issue_ticket(
        origin=ALLOWED_ORIGIN,
        connection=test_connection,
        authentication=BrowserAuthentication(
            user=admin_user,
            token_version_current=True,
            oidc_browser_session_id=oidc_session.id,
        ),
    )
    ok_backend = _FakeTransferSMBBackend()
    with patch("app.api.browser.SMBBackend", return_value=ok_backend):
        with client.websocket_connect(
            f"/api/browse/{test_connection.id}/transfer-ws/v1?ticket={ticket_obj.ticket_id}",
            headers={"Origin": ALLOWED_ORIGIN},
        ) as ws:
            ws.send_json({"type": "start", "path": "long-oidc.txt", "expected_size": 2})
            assert ws.receive_json()["type"] == "ready"
            ws.send_bytes(b"ok")
            assert ws.receive_json() == {"type": "ack", "bytes_received": 2}
            ws.send_json({"type": "finish", "bytes_sent": 2})
            terminal = ws.receive_json()
            assert terminal["result"]["status"] == "completed"

    # Revoking OIDC session mid-transfer rejects before_commit and discards stage.
    revoked_oidc_backend = _FakeTransferSMBBackend()

    def revoke_oidc_session() -> None:
        oidc_session.status = OidcBrowserSessionStatus.REVOKED
        session.add(oidc_session)
        session.commit()

    revoked_oidc_backend.before_commit_hook = revoke_oidc_session
    ticket_obj2 = transfer_ticket_store.issue_ticket(
        origin=ALLOWED_ORIGIN,
        connection=test_connection,
        authentication=BrowserAuthentication(
            user=admin_user,
            token_version_current=True,
            oidc_browser_session_id=oidc_session.id,
        ),
    )
    with patch("app.api.browser.SMBBackend", return_value=revoked_oidc_backend):
        with client.websocket_connect(
            f"/api/browse/{test_connection.id}/transfer-ws/v1?ticket={ticket_obj2.ticket_id}",
            headers={"Origin": ALLOWED_ORIGIN},
        ) as ws:
            ws.send_json({"type": "start", "path": "revoked-oidc.txt", "expected_size": 2})
            assert ws.receive_json()["type"] == "ready"
            ws.send_bytes(b"no")
            assert ws.receive_json() == {"type": "ack", "bytes_received": 2}
            ws.send_json({"type": "finish", "bytes_sent": 2})
            terminal = ws.receive_json()
            assert terminal["http_status"] == 401
            assert terminal["category"] == "auth_failed"
            assert "revoked-oidc.txt" in revoked_oidc_backend.stage_discarded


def test_download_emits_source_fingerprint_and_remove_verified_file_mappings(
    client: TestClient,
    test_connection: Connection,
    auth_headers_admin: dict[str, str],
) -> None:
    expected_fp = format_smb_source_fingerprint(42, 5, 134000000000000000)

    mock_download_backend = MagicMock()
    mock_download_backend.connect = AsyncMock()
    mock_download_backend.disconnect = AsyncMock()
    mock_download_backend.get_file_info = AsyncMock(
        return_value=FileInfo(name="a.txt", path="a.txt", type=FileType.FILE, size=5)
    )

    async def fake_open_download(path: str) -> tuple[Any, str, int]:
        async def _chunks() -> Any:
            yield b"hello"

        return _chunks(), expected_fp, 5

    mock_download_backend.open_download_stream = fake_open_download
    with patch("app.api.viewer.SMBBackend", return_value=mock_download_backend):
        resp = client.get(f"/api/viewer/{test_connection.id}/download?path=a.txt", headers=auth_headers_admin)
        assert resp.status_code == 200
        assert resp.content == b"hello"
        assert resp.headers.get(SOURCE_FINGERPRINT_HEADER) == expected_fp

    fake_backend = _FakeTransferSMBBackend()
    with patch("app.api.browser.SMBBackend", return_value=fake_backend):
        # Success -> 204
        ok = client.post(
            f"/api/browse/{test_connection.id}/remove-verified-file",
            json={"path": "a.txt", "fingerprint": expected_fp},
            headers=auth_headers_admin,
        )
        assert ok.status_code == 204
        assert fake_backend.removed_verified == [("a.txt", expected_fp)]

        # Invalid fingerprint -> 400
        bad = client.post(
            f"/api/browse/{test_connection.id}/remove-verified-file",
            json={"path": "a.txt", "fingerprint": "bad"},
            headers=auth_headers_admin,
        )
        assert bad.status_code == 400
        assert bad.json()["detail"]["code"] == "invalid_request"

        # Source changed -> 409 source_changed
        fake_backend.remove_verified_error = SMBSourceChangedError("changed")
        changed = client.post(
            f"/api/browse/{test_connection.id}/remove-verified-file",
            json={"path": "a.txt", "fingerprint": expected_fp},
            headers=auth_headers_admin,
        )
        assert changed.status_code == 409
        assert changed.json()["detail"]["code"] == "source_changed"

        # Replaced by directory / link -> 409 not_a_file
        fake_backend.remove_verified_error = SMBNotARegularFileError("dir")
        not_file = client.post(
            f"/api/browse/{test_connection.id}/remove-verified-file",
            json={"path": "a.txt", "fingerprint": expected_fp},
            headers=auth_headers_admin,
        )
        assert not_file.status_code == 409
        assert not_file.json()["detail"]["code"] == "not_a_file"

        # Uncertain disposition -> 409 mutation_uncertain
        fake_backend.remove_verified_error = SMBMutationUncertain()
        uncertain = client.post(
            f"/api/browse/{test_connection.id}/remove-verified-file",
            json={"path": "a.txt", "fingerprint": expected_fp},
            headers=auth_headers_admin,
        )
        assert uncertain.status_code == 409
        assert uncertain.json()["detail"]["code"] == "mutation_uncertain"

        # Missing file -> 404 item_not_found
        fake_backend.remove_verified_error = FileNotFoundError("missing")
        missing = client.post(
            f"/api/browse/{test_connection.id}/remove-verified-file",
            json={"path": "a.txt", "fingerprint": expected_fp},
            headers=auth_headers_admin,
        )
        assert missing.status_code == 404
        assert missing.json()["detail"]["code"] == "item_not_found"


@pytest.mark.asyncio
async def test_smb_stage_cleanup_on_cancellation_and_precommit_vs_commit_uncertainty() -> None:
    backend = SMBBackend(host="smb.local", share_name="share", username="u", password="p")
    removed_paths: list[str] = []
    closed = []

    class _FakeHandle:
        def write(self, data: bytes) -> int:
            return len(data)

        def close(self) -> None:
            closed.append(True)

    fake_pool = MagicMock()
    fake_pool.connection_diagnostics.return_value = {}
    fake_pool.generation_aborting.return_value = False
    fake_pool.retain_connection_until_future_complete = AsyncMock()

    class _Lease:
        async def __aenter__(self) -> None:
            return None

        async def __aexit__(self, *args: object) -> None:
            return None

    fake_pool.get_connection.return_value = _Lease()

    async def cancelled_stream() -> Any:
        yield b"abc"
        raise asyncio.CancelledError()

    with (
        patch("app.storage.smb.get_connection_pool", AsyncMock(return_value=fake_pool)),
        patch("app.storage.smb.smbclient.open_file", return_value=_FakeHandle()),
        patch("app.storage.smb.smbclient.remove", side_effect=lambda path, **kw: removed_paths.append(path)),
    ):
        with pytest.raises(asyncio.CancelledError):
            await backend.stage_and_commit_new_file_from_stream(
                "file.bin",
                cancelled_stream(),
                before_commit=AsyncMock(return_value=False),
            )

    assert closed == [True]
    assert len(removed_paths) == 1
    assert ".file.bin.sambee-stage-" in removed_paths[0]


@pytest.mark.asyncio
async def test_smb_remove_verified_file_opens_handle_once_and_deletes_while_open() -> None:
    """Confirm SMBFileIO is opened before SMBFileTransaction so delete runs on the same open file_id."""
    from smbclient._os import FileAttributes
    from smbprotocol.exceptions import SMBOSError
    from smbprotocol.file_info import FileBasicInformation, FileInternalInformation, FileStandardInformation
    from smbprotocol.header import NtStatus
    from smbprotocol.open import (
        ShareAccess,
        SMB2CreateRequest,
        SMB2QueryInfoRequest,
        SMB2SetInfoRequest,
        SMB2SetInfoResponse,
    )

    backend = SMBBackend(host="smb.local", share_name="share", username="u", password="p")
    expected_fp = format_smb_source_fingerprint(777, 128, 134000000000000000)

    def _run_case(
        *,
        file_attributes: int = FileAttributes.FILE_ATTRIBUTE_NORMAL,
        index_number: int = 777,
        open_error: Exception | None = None,
    ) -> dict[str, Any]:
        events: list[str] = []
        set_info_called_while_open: list[bool] = []
        compound_request_types: list[list[type]] = []
        share_access_seen: list[int] = []

        class _FakeConnection:
            def send_compound(self, msgs: list[Any], sid: int, tid: int, related: bool = True) -> list[Any]:
                compound_request_types.append([type(m) for m in msgs])
                return list(msgs)

            def send(self, req: Any, sid: int, tid: int) -> Any:
                assert isinstance(req, SMB2SetInfoRequest)
                events.append("set_info")
                set_info_called_while_open.append(fake_open.connected and req["file_id"].get_value() == b"\x01" * 16)
                if not fake_open.connected:
                    raise RuntimeError("STATUS_FILE_CLOSED")
                return req

            def receive(self, req: Any) -> dict[str, Any]:
                if isinstance(req, SMB2QueryInfoRequest):
                    info_class = req["file_info_class"].get_value()
                    if info_class == FileBasicInformation.INFO_CLASS:
                        info = FileBasicInformation()
                        info["last_write_time"] = 134000000000000000
                        buf = info.pack()
                    elif info_class == FileInternalInformation.INFO_CLASS:
                        info = FileInternalInformation()
                        info["index_number"] = index_number
                        buf = info.pack()
                    else:
                        info = FileStandardInformation()
                        info["end_of_file"] = 128
                        info["directory"] = False
                        buf = info.pack()
                    from smbprotocol.open import SMB2QueryInfoResponse

                    resp = SMB2QueryInfoResponse()
                    resp["buffer"] = buf
                    return {"data": MagicMock(get_value=lambda b=resp.pack(): b)}
                if isinstance(req, SMB2SetInfoRequest):
                    resp = SMB2SetInfoResponse()
                    return {"data": MagicMock(get_value=lambda b=resp.pack(): b)}
                raise AssertionError(f"Unexpected SMB request: {type(req)}")

        fake_conn = _FakeConnection()
        fake_tree = MagicMock()
        fake_tree.session.session_id = 1
        fake_tree.tree_connect_id = 2

        class _FakeOpen:
            def __init__(self, tree: Any, name: str) -> None:
                self.tree_connect = tree
                self.connection = fake_conn
                self.connected = False
                self.file_id = b"\x00" * 16
                self.file_attributes: int | None = None

            def create(self, *args: Any, send: bool = True, **kwargs: Any) -> Any:
                share_access_seen.append(int(kwargs.get("share_access", args[3] if len(args) > 3 else 0)))
                req = SMB2CreateRequest()

                def _unpack(_resp: Any) -> None:
                    if open_error is not None:
                        raise open_error
                    events.append("open")
                    self.connected = True
                    self.file_id = b"\x01" * 16
                    self.file_attributes = file_attributes

                if not send:
                    return (req, _unpack)
                _unpack(None)
                return None

            def close(self, send: bool = True) -> Any:
                events.append("close")
                self.connected = False
                self.file_id = b"\x00" * 16
                return None

        fake_open = _FakeOpen(fake_tree, "doc.txt")

        fake_pool = MagicMock()
        fake_pool.connection_diagnostics.return_value = {}
        fake_pool.generation_aborting.return_value = False

        class _Lease:
            async def __aenter__(self) -> None:
                return None

            async def __aexit__(self, *args: object) -> None:
                return None

        fake_pool.get_connection.return_value = _Lease()
        return {
            "events": events,
            "set_info_called_while_open": set_info_called_while_open,
            "compound_request_types": compound_request_types,
            "share_access_seen": share_access_seen,
            "fake_open": fake_open,
            "fake_tree": fake_tree,
            "fake_pool": fake_pool,
        }

    # 1. Happy path: open (denying write sharing) -> compound query_info -> set_info while open -> close once.
    case_ok = _run_case()
    with (
        patch("app.storage.smb.get_connection_pool", AsyncMock(return_value=case_ok["fake_pool"])),
        patch("smbclient._io.get_smb_tree", return_value=(case_ok["fake_tree"], "doc.txt")),
        patch("smbclient._io.Open", return_value=case_ok["fake_open"]),
    ):
        await backend.remove_verified_file("doc.txt", expected_fp)

    assert case_ok["events"] == ["open", "set_info", "close"]
    assert case_ok["set_info_called_while_open"] == [True]
    assert case_ok["share_access_seen"] == [ShareAccess.FILE_SHARE_READ | ShareAccess.FILE_SHARE_DELETE]
    # Compound 0 is opened.open() [SMB2CreateRequest]; compound 1 is query_info [3x SMB2QueryInfoRequest] without Create/Close.
    assert len(case_ok["compound_request_types"]) == 2
    assert case_ok["compound_request_types"][0] == [SMB2CreateRequest]
    assert SMB2CreateRequest not in case_ok["compound_request_types"][1]

    # 2. Reparse point detected immediately from opened handle attributes without sending set_info.
    case_link = _run_case(file_attributes=FileAttributes.FILE_ATTRIBUTE_REPARSE_POINT)
    with (
        patch("app.storage.smb.get_connection_pool", AsyncMock(return_value=case_link["fake_pool"])),
        patch("smbclient._io.get_smb_tree", return_value=(case_link["fake_tree"], "doc.txt")),
        patch("smbclient._io.Open", return_value=case_link["fake_open"]),
    ):
        with pytest.raises(SMBNotARegularFileError):
            await backend.remove_verified_file("doc.txt", expected_fp)
    assert case_link["events"] == ["open", "close"]

    # 3. Changed index_number raises SMBSourceChangedError without sending set_info.
    case_changed = _run_case(index_number=999)
    with (
        patch("app.storage.smb.get_connection_pool", AsyncMock(return_value=case_changed["fake_pool"])),
        patch("smbclient._io.get_smb_tree", return_value=(case_changed["fake_tree"], "doc.txt")),
        patch("smbclient._io.Open", return_value=case_changed["fake_open"]),
    ):
        with pytest.raises(SMBSourceChangedError):
            await backend.remove_verified_file("doc.txt", expected_fp)
    assert case_changed["events"] == ["open", "close"]

    # 4. Concurrent writer (STATUS_SHARING_VIOLATION) raises SMBSourceChangedError so the source is kept.
    case_busy = _run_case(open_error=SMBOSError(NtStatus.STATUS_SHARING_VIOLATION, "doc.txt"))
    with (
        patch("app.storage.smb.get_connection_pool", AsyncMock(return_value=case_busy["fake_pool"])),
        patch("smbclient._io.get_smb_tree", return_value=(case_busy["fake_tree"], "doc.txt")),
        patch("smbclient._io.Open", return_value=case_busy["fake_open"]),
    ):
        with pytest.raises(SMBSourceChangedError):
            await backend.remove_verified_file("doc.txt", expected_fp)
    assert case_busy["events"] == []


@pytest.mark.asyncio
async def test_smb_remove_verified_file_closes_late_handle_after_cancel_during_open() -> None:
    """Cancelling while verified-delete open is blocked still closes the handle returned later."""
    import threading

    from smbprotocol.open import SMB2CreateRequest

    backend = SMBBackend(host="smb.local", share_name="share", username="u", password="p")
    expected_fp = format_smb_source_fingerprint(777, 128, 134000000000000000)

    open_entered = threading.Event()
    allow_open_finish = threading.Event()
    late_closed = threading.Event()

    class _FakeConnection:
        def send_compound(self, msgs: list[Any], sid: int, tid: int, related: bool = True) -> list[Any]:
            return list(msgs)

    fake_tree = MagicMock()
    fake_tree.session.session_id = 1
    fake_tree.tree_connect_id = 2

    class _SlowFakeOpen:
        def __init__(self, tree: Any, name: str) -> None:
            self.tree_connect = tree
            self.connection = _FakeConnection()
            self.connected = False
            self.file_id = b"\x00" * 16
            self.file_attributes: int | None = None

        def create(self, *args: Any, send: bool = True, **kwargs: Any) -> Any:
            req = SMB2CreateRequest()

            def _unpack(_resp: Any) -> None:
                open_entered.set()
                allow_open_finish.wait(timeout=5.0)
                self.connected = True
                self.file_id = b"\x01" * 16

            if not send:
                return (req, _unpack)
            _unpack(None)
            return None

        def close(self, send: bool = True) -> None:
            self.connected = False
            late_closed.set()

    fake_open = _SlowFakeOpen(fake_tree, "doc.txt")
    fake_pool = MagicMock()
    fake_pool.connection_diagnostics.return_value = {}
    fake_pool.generation_aborting.return_value = False
    fake_pool.retain_connection_until_future_complete = AsyncMock()

    class _Lease:
        async def __aenter__(self) -> None:
            return None

        async def __aexit__(self, *args: object) -> None:
            return None

    fake_pool.get_connection.return_value = _Lease()

    with (
        patch("app.storage.smb.get_connection_pool", AsyncMock(return_value=fake_pool)),
        patch("smbclient._io.get_smb_tree", return_value=(fake_tree, "doc.txt")),
        patch("smbclient._io.Open", return_value=fake_open),
    ):
        task = asyncio.create_task(backend.remove_verified_file("doc.txt", expected_fp))
        assert await asyncio.to_thread(open_entered.wait, 5.0)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        allow_open_finish.set()
        assert await asyncio.to_thread(late_closed.wait, 5.0)

    fake_pool.retain_connection_until_future_complete.assert_awaited_once()


class _SingleOwnerTestWebSocket:
    """Async WebSocket double that fails if two coroutines call receive() concurrently."""

    def __init__(
        self,
        *,
        ticket: str,
        origin: str = ALLOWED_ORIGIN,
        accept_error: Exception | None = None,
    ) -> None:
        self.query_params = {"ticket": ticket}
        self.headers = {"origin": origin, "host": "testserver"}
        self.url = MagicMock(netloc="testserver")
        self.app = MagicMock()
        self.accept_error = accept_error
        self.accepted = False
        self.close_calls: list[tuple[int, str | None]] = []
        self.sent_json: list[dict[str, Any]] = []
        self.active_receivers = 0
        self.max_concurrent_receivers = 0
        self.receive_cancelled_count = 0
        self.receive_active_on_send_result: list[int] = []
        self._incoming: asyncio.Queue[dict[str, Any] | BaseException] = asyncio.Queue()

    def push_json(self, payload: dict[str, Any]) -> None:
        self._incoming.put_nowait({"type": "websocket.receive", "text": json.dumps(payload)})

    def push_bytes(self, data: bytes) -> None:
        self._incoming.put_nowait({"type": "websocket.receive", "bytes": data})

    def push_disconnect(self) -> None:
        self._incoming.put_nowait({"type": "websocket.disconnect", "code": 1006})

    async def accept(self) -> None:
        if self.accept_error is not None:
            raise self.accept_error
        self.accepted = True

    async def receive(self) -> dict[str, Any]:
        self.active_receivers += 1
        self.max_concurrent_receivers = max(self.max_concurrent_receivers, self.active_receivers)
        assert self.active_receivers == 1, "Concurrent websocket.receive() detected"
        try:
            item = await self._incoming.get()
            if isinstance(item, BaseException):
                raise item
            return item
        except asyncio.CancelledError:
            self.receive_cancelled_count += 1
            raise
        finally:
            self.active_receivers -= 1

    async def send_json(self, data: dict[str, Any]) -> None:
        if data.get("type") == "result":
            self.receive_active_on_send_result.append(self.active_receivers)
        self.sent_json.append(data)

    async def close(self, code: int = 1000, reason: str | None = None) -> None:
        self.close_calls.append((code, reason))


def _issue_direct_ticket(user: User, connection: Connection) -> tuple[str, str]:
    from app.core.security import BrowserAuthentication

    share_key = build_share_concurrency_key(connection)
    issued = transfer_ticket_store.issue_ticket(
        origin=ALLOWED_ORIGIN,
        connection=connection,
        authentication=BrowserAuthentication(
            user=user,
            oidc_browser_session_id=None,
            authentication_enforced=True,
            token_version_current=True,
        ),
    )
    return issued.ticket_id, share_key


@pytest.mark.asyncio
async def test_ws_accept_failure_releases_slot_without_closing_unaccepted_socket(
    session: Session,
    admin_user: User,
    test_connection: Connection,
) -> None:
    """An exception or disconnect during websocket.accept() releases the ticket slot and skips close()."""
    from contextlib import contextmanager

    from app.api.browser import transfer_ws_endpoint

    ticket, share_key = _issue_direct_ticket(admin_user, test_connection)
    ws = _SingleOwnerTestWebSocket(ticket=ticket, accept_error=WebSocketDisconnect(code=1006))

    @contextmanager
    def _fake_session(_ws: Any) -> Any:
        yield session

    with (
        patch("app.api.browser._open_websocket_session", side_effect=_fake_session),
        pytest.raises(WebSocketDisconnect),
    ):
        await transfer_ws_endpoint(ws, test_connection.id)  # type: ignore[arg-type]

    assert ws.accepted is False
    assert ws.close_calls == []
    assert transfer_ticket_store.active_count_for_share(share_key) == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["cancel", "disconnect"])
async def test_ws_pre_ready_cancel_and_disconnect_before_handoff(
    session: Session,
    admin_user: User,
    test_connection: Connection,
    mode: str,
) -> None:
    """Pre-ready cancel or disconnect stops blocked SMB preparation without sending ready and releases the slot."""
    from contextlib import contextmanager

    from app.api.browser import transfer_ws_endpoint

    ticket, share_key = _issue_direct_ticket(admin_user, test_connection)
    ws = _SingleOwnerTestWebSocket(ticket=ticket)
    ws.push_json(
        {
            "type": "start",
            "path": "slow.bin",
            "expected_size": 4,
            "target_resolution_policy": "ask",
        }
    )

    entered_stage_open = asyncio.Event()
    cleanup_ran = False

    class _BlockedPreReadyBackend(_FakeTransferSMBBackend):
        async def stage_and_commit_new_file_from_stream(self, path: str, stream: Any, **kwargs: Any) -> int:
            nonlocal cleanup_ran
            entered_stage_open.set()
            try:
                await asyncio.Future()
            finally:
                cleanup_ran = True
                self.stage_discarded.append(path)

    fake_backend = _BlockedPreReadyBackend()

    @contextmanager
    def _fake_session(_ws: Any) -> Any:
        yield session

    with (
        patch("app.api.browser._open_websocket_session", side_effect=_fake_session),
        patch("app.api.browser.SMBBackend", return_value=fake_backend),
    ):
        endpoint_task = asyncio.create_task(transfer_ws_endpoint(ws, test_connection.id))  # type: ignore[arg-type]
        await asyncio.wait_for(entered_stage_open.wait(), timeout=2.0)
        assert transfer_ticket_store.active_count_for_share(share_key) == 1

        if mode == "cancel":
            ws.push_json({"type": "cancel"})
        else:
            ws.push_disconnect()

        await asyncio.wait_for(endpoint_task, timeout=2.0)

    assert cleanup_ran is True
    assert fake_backend.stage_discarded == ["slow.bin"]
    assert all(msg.get("type") != "ready" for msg in ws.sent_json)
    assert ws.max_concurrent_receivers == 1
    assert transfer_ticket_store.active_count_for_share(share_key) == 0
    if mode == "cancel":
        assert len(ws.sent_json) == 1
        assert ws.sent_json[0]["type"] == "result"
        assert ws.sent_json[0]["result"]["status"] == "cancelled"
        assert ws.receive_active_on_send_result == [0]
    else:
        assert ws.sent_json == []
        assert ws.close_calls == []


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["happy", "cancel_after_ready"])
async def test_ws_post_handoff_happy_path_and_cancel_single_owner_receive(
    session: Session,
    admin_user: User,
    test_connection: Connection,
    mode: str,
) -> None:
    """Transition from pre-ready watcher to post-ready reader never overlaps websocket.receive()."""
    from contextlib import contextmanager

    from app.api.browser import transfer_ws_endpoint

    ticket, share_key = _issue_direct_ticket(admin_user, test_connection)
    ws = _SingleOwnerTestWebSocket(ticket=ticket)
    ws.push_json(
        {
            "type": "start",
            "path": "handoff.bin",
            "expected_size": 4,
            "target_resolution_policy": "ask",
        }
    )

    ready_seen = asyncio.Event()
    original_send_json = ws.send_json

    async def _observing_send_json(data: dict[str, Any]) -> None:
        await original_send_json(data)
        if data.get("type") == "ready":
            ready_seen.set()

    ws.send_json = _observing_send_json  # type: ignore[method-assign]
    fake_backend = _FakeTransferSMBBackend()

    @contextmanager
    def _fake_session(_ws: Any) -> Any:
        yield session

    with (
        patch("app.api.browser._open_websocket_session", side_effect=_fake_session),
        patch("app.api.browser.SMBBackend", return_value=fake_backend),
    ):
        endpoint_task = asyncio.create_task(transfer_ws_endpoint(ws, test_connection.id))  # type: ignore[arg-type]
        await asyncio.wait_for(ready_seen.wait(), timeout=2.0)

        if mode == "happy":
            ws.push_bytes(b"data")
            ws.push_json({"type": "finish", "bytes_sent": 4})
        else:
            ws.push_json({"type": "cancel"})

        await asyncio.wait_for(endpoint_task, timeout=2.0)

    assert ws.max_concurrent_receivers == 1
    assert transfer_ticket_store.active_count_for_share(share_key) == 0
    if mode == "happy":
        assert fake_backend.files["handoff.bin"] == b"data"
        assert ws.sent_json[-1]["result"]["status"] == "completed"
    else:
        assert fake_backend.stage_discarded == ["handoff.bin"]
        assert ws.sent_json[-1]["result"]["status"] == "cancelled"


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["conflict", "skip", "smb_error"])
async def test_ws_pre_ready_conflict_skip_and_error_stop_watcher_cleanly(
    session: Session,
    admin_user: User,
    test_connection: Connection,
    case: str,
) -> None:
    """Pre-ready conflict, skip, or SMB error stops and awaits pre_ready_watcher before sending result."""
    from contextlib import contextmanager

    from app.api.browser import transfer_ws_endpoint

    ticket, share_key = _issue_direct_ticket(admin_user, test_connection)
    ws = _SingleOwnerTestWebSocket(ticket=ticket)
    policy = "skip" if case == "skip" else "ask"
    ws.push_json(
        {
            "type": "start",
            "path": "existing.bin",
            "expected_size": 4,
            "target_resolution_policy": policy,
        }
    )

    fake_backend = _FakeTransferSMBBackend()
    if case in ("conflict", "skip"):
        fake_backend.files["existing.bin"] = b"old!"
    else:
        fake_backend.stage_open_error = SMBTransferStageError("Stage open failed")

    @contextmanager
    def _fake_session(_ws: Any) -> Any:
        yield session

    with (
        patch("app.api.browser._open_websocket_session", side_effect=_fake_session),
        patch("app.api.browser.SMBBackend", return_value=fake_backend),
    ):
        await asyncio.wait_for(transfer_ws_endpoint(ws, test_connection.id), timeout=2.0)  # type: ignore[arg-type]

    assert ws.max_concurrent_receivers == 1
    assert ws.active_receivers == 0
    assert ws.receive_active_on_send_result == [0]
    assert transfer_ticket_store.active_count_for_share(share_key) == 0
    assert len(ws.sent_json) == 1
    if case == "conflict":
        assert ws.sent_json[0]["http_status"] == 409
    elif case == "skip":
        assert ws.sent_json[0]["result"]["status"] == "skipped"
    else:
        assert ws.sent_json[0]["category"] == "destination_write_failed"


@pytest.mark.asyncio
@pytest.mark.parametrize("with_client_cancel_first", [False, True])
async def test_ws_outer_endpoint_shutdown_propagates_cancelled_error_and_releases_slot(
    session: Session,
    admin_user: User,
    test_connection: Connection,
    with_client_cancel_first: bool,
) -> None:
    """Outer shutdown propagates CancelledError even after watcher_outcome is set, never sends ready, and releases the slot."""
    from contextlib import contextmanager

    from app.api.browser import transfer_ws_endpoint

    ticket, share_key = _issue_direct_ticket(admin_user, test_connection)
    ws = _SingleOwnerTestWebSocket(ticket=ticket)
    ws.push_json(
        {
            "type": "start",
            "path": "shutdown.bin",
            "expected_size": 4,
            "target_resolution_policy": "ask",
        }
    )

    entered_pre_ready = asyncio.Event()
    entered_shielded_cleanup = asyncio.Event()
    allow_cleanup_finish = asyncio.Event()
    publish_cancelled = False

    class _ShutdownTestBackend(_FakeTransferSMBBackend):
        async def stage_and_commit_new_file_from_stream(self, path: str, stream: Any, **kwargs: Any) -> int:
            nonlocal publish_cancelled
            entered_pre_ready.set()
            try:
                await asyncio.Future()
            except asyncio.CancelledError:
                publish_cancelled = True
                if with_client_cancel_first:
                    entered_shielded_cleanup.set()
                    await asyncio.shield(allow_cleanup_finish.wait())
                raise

    fake_backend = _ShutdownTestBackend()

    @contextmanager
    def _fake_session(_ws: Any) -> Any:
        yield session

    with (
        patch("app.api.browser._open_websocket_session", side_effect=_fake_session),
        patch("app.api.browser.SMBBackend", return_value=fake_backend),
    ):
        endpoint_task = asyncio.create_task(transfer_ws_endpoint(ws, test_connection.id))  # type: ignore[arg-type]
        await asyncio.wait_for(entered_pre_ready.wait(), timeout=2.0)

        if with_client_cancel_first:
            ws.push_json({"type": "cancel"})
            await asyncio.wait_for(entered_shielded_cleanup.wait(), timeout=2.0)
            # Cancel outer endpoint while publish_task is mid-cleanup after watcher_outcome == "cancelled".
            endpoint_task.cancel()
            allow_cleanup_finish.set()
        else:
            endpoint_task.cancel()

        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(endpoint_task, timeout=2.0)

    assert publish_cancelled is True
    assert all(msg.get("type") != "ready" for msg in ws.sent_json)
    assert ws.active_receivers == 0
    assert transfer_ticket_store.active_count_for_share(share_key) == 0


@pytest.mark.asyncio
async def test_smb_stage_cleanup_propagates_shutdown_cancellation_after_skip() -> None:
    """Shutdown cancellation during shielded stage removal after a skip propagates while background removal finishes."""
    import threading

    from app.api.browser import _SkipDestinationCommit

    backend = SMBBackend(host="smb.local", share_name="share", username="u", password="p")
    remove_entered = threading.Event()
    allow_remove_finish = threading.Event()
    removed_paths: list[str] = []

    class _FakeHandle:
        def write(self, data: bytes) -> int:
            return len(data)

        def close(self) -> None:
            return None

    fake_pool = MagicMock()
    fake_pool.connection_diagnostics.return_value = {}
    fake_pool.generation_aborting.return_value = False
    fake_pool.retain_connection_until_future_complete = AsyncMock()

    class _Lease:
        async def __aenter__(self) -> None:
            return None

        async def __aexit__(self, *args: object) -> None:
            return None

    fake_pool.get_connection.return_value = _Lease()

    def _blocking_remove(path: str, **_kw: Any) -> None:
        remove_entered.set()
        allow_remove_finish.wait(timeout=5.0)
        removed_paths.append(path)

    async def _one_chunk() -> Any:
        yield b"abc"

    async def _skip_before_commit() -> bool:
        raise _SkipDestinationCommit()

    with (
        patch("app.storage.smb.get_connection_pool", AsyncMock(return_value=fake_pool)),
        patch("app.storage.smb.smbclient.open_file", return_value=_FakeHandle()),
        patch("app.storage.smb.smbclient.remove", side_effect=_blocking_remove),
    ):
        task = asyncio.create_task(
            backend.stage_and_commit_new_file_from_stream(
                "file.bin",
                _one_chunk(),
                before_commit=_skip_before_commit,
            )
        )
        assert await asyncio.to_thread(remove_entered.wait, 5.0)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=2.0)

        allow_remove_finish.set()
        for _ in range(50):
            if removed_paths:
                break
            await asyncio.sleep(0.01)

    assert len(removed_paths) == 1
    assert ".file.bin.sambee-stage-" in removed_paths[0]


@pytest.mark.asyncio
async def test_ws_shutdown_before_terminal_result_suppresses_frame_and_propagates_cancel(
    session: Session,
    admin_user: User,
    test_connection: Connection,
) -> None:
    """Shutdown arriving after publish_task returns skipped suppresses the terminal frame and propagates CancelledError."""
    from contextlib import contextmanager

    from app.api.browser import transfer_ws_endpoint

    ticket, share_key = _issue_direct_ticket(admin_user, test_connection)
    ws = _SingleOwnerTestWebSocket(ticket=ticket)
    ws.push_json(
        {
            "type": "start",
            "path": "existing.bin",
            "expected_size": 4,
            "target_resolution_policy": "skip",
        }
    )

    endpoint_task_ref: list[asyncio.Task[None]] = []
    publish_returned = False
    original_receive = ws.receive

    async def _cancel_endpoint_when_watcher_stops() -> dict[str, Any]:
        try:
            return await original_receive()
        except asyncio.CancelledError:
            # Fires inside send_terminal_result -> stop_pre_ready_watcher after publish_task returned skipped.
            if publish_returned and endpoint_task_ref:
                endpoint_task_ref[0].cancel()
            raise

    ws.receive = _cancel_endpoint_when_watcher_stops  # type: ignore[method-assign]

    class _TrackingSkipBackend(_FakeTransferSMBBackend):
        async def disconnect(self) -> None:
            nonlocal publish_returned
            publish_returned = True

    fake_backend = _TrackingSkipBackend()
    fake_backend.files["existing.bin"] = b"old!"

    @contextmanager
    def _fake_session(_ws: Any) -> Any:
        yield session

    with (
        patch("app.api.browser._open_websocket_session", side_effect=_fake_session),
        patch("app.api.browser.SMBBackend", return_value=fake_backend),
    ):
        endpoint_task = asyncio.create_task(transfer_ws_endpoint(ws, test_connection.id))  # type: ignore[arg-type]
        endpoint_task_ref.append(endpoint_task)
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(endpoint_task, timeout=2.0)

    assert publish_returned is True
    assert ws.sent_json == []
    assert ws.active_receivers == 0
    assert transfer_ticket_store.active_count_for_share(share_key) == 0


@pytest.mark.asyncio
async def test_smb_stage_open_cancel_retains_pool_lease_until_late_cleanup_finishes() -> None:
    """Retiring the pooled SMB connection waits until late handle close and stage removal complete."""
    import threading

    from app.storage.smb_pool import SMBConnectionPool

    pool = SMBConnectionPool()
    backend = SMBBackend(host="smb.local", share_name="share", username="u", password="p")

    events: list[str] = []
    open_entered = threading.Event()
    allow_open_finish = threading.Event()
    reset_done = threading.Event()

    class _FakeLateHandle:
        def close(self) -> None:
            events.append("close")

    def _blocking_open(*_args: Any, **_kwargs: Any) -> _FakeLateHandle:
        open_entered.set()
        allow_open_finish.wait(timeout=5.0)
        events.append("open")
        return _FakeLateHandle()

    def _fake_remove(*_args: Any, **_kwargs: Any) -> None:
        events.append("remove")

    def _fake_reset(*_args: Any, **_kwargs: Any) -> None:
        events.append("reset")
        reset_done.set()

    async def _empty_stream() -> Any:
        if False:
            yield b""

    with (
        patch("app.storage.smb.get_connection_pool", AsyncMock(return_value=pool)),
        patch("app.storage.smb_pool.ScanCreditConnection"),
        patch("app.storage.smb_pool.smbclient.register_session"),
        patch("app.storage.smb_pool.smbclient.reset_connection_cache", side_effect=_fake_reset),
        patch("app.storage.smb.smbclient.open_file", side_effect=_blocking_open),
        patch("app.storage.smb.smbclient.remove", side_effect=_fake_remove),
    ):
        task = asyncio.create_task(
            backend.stage_and_commit_new_file_from_stream(
                "late-cleanup.bin",
                _empty_stream(),
                before_commit=AsyncMock(return_value=False),
            )
        )
        assert await asyncio.to_thread(open_entered.wait, 5.0)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=2.0)

        # Retire the connection as an SMB connection update does while late cleanup is still pending.
        await pool.invalidate_connection_cache(backend._connection_cache)
        assert reset_done.is_set() is False

        allow_open_finish.set()
        assert await asyncio.to_thread(reset_done.wait, 5.0)

    assert events == ["open", "close", "remove", "reset"]


@pytest.mark.asyncio
async def test_smb_late_stage_close_timeout_aborts_connection_and_retains_lease_until_worker_exits() -> None:
    """A stalled late stage handle close times out, aborts the connection, and retains the pool lease until the worker exits."""
    import threading

    from app.storage.smb_pool import SMBConnectionPool

    pool = SMBConnectionPool()
    backend = SMBBackend(host="smb.local", share_name="share", username="u", password="p")

    open_entered = threading.Event()
    allow_open_finish = threading.Event()
    close_entered = threading.Event()
    allow_close_finish = threading.Event()
    reset_done = threading.Event()
    remove_called = False

    class _StalledLateHandle:
        def close(self) -> None:
            close_entered.set()
            allow_close_finish.wait(timeout=5.0)

    def _blocking_open(*_args: Any, **_kwargs: Any) -> _StalledLateHandle:
        open_entered.set()
        allow_open_finish.wait(timeout=5.0)
        return _StalledLateHandle()

    def _fake_remove(*_args: Any, **_kwargs: Any) -> None:
        nonlocal remove_called
        remove_called = True

    def _fake_reset(*_args: Any, **_kwargs: Any) -> None:
        reset_done.set()

    async def _empty_stream() -> Any:
        if False:
            yield b""

    with (
        patch("app.storage.smb.SMB_FILE_CLOSE_TIMEOUT_SECONDS", 0.05),
        patch("app.storage.smb.get_connection_pool", AsyncMock(return_value=pool)),
        patch("app.storage.smb_pool.ScanCreditConnection"),
        patch("app.storage.smb_pool.smbclient.register_session"),
        patch("app.storage.smb_pool.smbclient.reset_connection_cache", side_effect=_fake_reset),
        patch("app.storage.smb.smbclient.open_file", side_effect=_blocking_open),
        patch("app.storage.smb.smbclient.remove", side_effect=_fake_remove),
    ):
        task = asyncio.create_task(
            backend.stage_and_commit_new_file_from_stream(
                "stalled-close.bin",
                _empty_stream(),
                before_commit=AsyncMock(return_value=False),
            )
        )
        assert await asyncio.to_thread(open_entered.wait, 5.0)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=2.0)

        allow_open_finish.set()
        assert await asyncio.to_thread(close_entered.wait, 5.0)

        # Wait past the 50 ms close timeout for connection abort to trigger while the close worker is still blocked.
        for _ in range(100):
            if pool.generation_aborting(backend._connection_cache):
                break
            await asyncio.sleep(0.01)

        assert pool.generation_aborting(backend._connection_cache) is True
        # The pool lease stays held until the blocked close worker exits, so reset hasn't run yet.
        assert reset_done.is_set() is False
        assert remove_called is False

        allow_close_finish.set()
        assert await asyncio.to_thread(reset_done.wait, 5.0)

    assert remove_called is False


@pytest.mark.asyncio
async def test_smb_open_timeout_late_close_removes_stage_through_fresh_pooled_connection() -> None:
    """After an open timeout aborts the old connection, a successful late close still removes the stage via a fresh connection."""
    import threading

    from app.storage.smb_pool import SMBConnectionPool

    pool = SMBConnectionPool()
    backend = SMBBackend(host="smb.local", share_name="share", username="u", password="p")

    open_entered = threading.Event()
    allow_open_finish = threading.Event()
    close_done = threading.Event()
    remove_done = threading.Event()
    old_reset_done = threading.Event()
    removed: list[tuple[str, dict[str, Any]]] = []

    class _FastLateHandle:
        def close(self) -> None:
            close_done.set()

    def _slow_open(*_args: Any, **_kwargs: Any) -> _FastLateHandle:
        open_entered.set()
        allow_open_finish.wait(timeout=5.0)
        return _FastLateHandle()

    def _fake_remove(smb_path: str, **kwargs: Any) -> None:
        removed.append((smb_path, kwargs["connection_cache"]))
        remove_done.set()

    def _fake_reset(*_args: Any, **kwargs: Any) -> None:
        if kwargs.get("connection_cache") is backend._connection_cache:
            old_reset_done.set()

    async def _empty_stream() -> Any:
        if False:
            yield b""

    with (
        patch("app.storage.smb.SMB_FILE_OPEN_TIMEOUT_SECONDS", 0.05),
        patch("app.storage.smb.get_connection_pool", AsyncMock(return_value=pool)),
        patch("app.storage.smb_pool.ScanCreditConnection"),
        patch("app.storage.smb_pool.smbclient.register_session"),
        patch("app.storage.smb_pool.smbclient.reset_connection_cache", side_effect=_fake_reset),
        patch("app.storage.smb.smbclient.open_file", side_effect=_slow_open),
        patch("app.storage.smb.smbclient.remove", side_effect=_fake_remove),
    ):
        with pytest.raises(SMBTransferStageError):
            await backend.stage_and_commit_new_file_from_stream(
                "open-timeout.bin",
                _empty_stream(),
                before_commit=AsyncMock(return_value=False),
            )

        assert pool.generation_aborting(backend._connection_cache) is True
        allow_open_finish.set()
        assert await asyncio.to_thread(close_done.wait, 5.0)
        assert await asyncio.to_thread(remove_done.wait, 5.0)
        assert await asyncio.to_thread(old_reset_done.wait, 5.0)

    assert len(removed) == 1
    stage_path, remove_cache = removed[0]
    assert ".open-timeout.bin.sambee-stage-" in stage_path
    assert remove_cache is not backend._connection_cache
