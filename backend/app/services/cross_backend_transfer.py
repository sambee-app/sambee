"""Ticket management, browser Origin validation, concurrency admission, and live auth for cross-backend transfers."""

from __future__ import annotations

import secrets
import threading
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from time import monotonic
from urllib.parse import urlsplit

from fastapi import HTTPException, status
from sqlmodel import Session

from app.core.cross_backend_transfer_contract import (
    MAX_ACTIVE_TRANSFERS_PER_SHARE,
    MAX_PENDING_TICKETS,
    TICKET_TTL_SECONDS,
    TRANSFER_CONCURRENCY_LIMIT_CODE,
)
from app.core.environment import DEV_CORS_ORIGINS, IS_DEVELOPMENT
from app.core.security import BrowserAuthentication, is_user_expired, require_password_change_completed
from app.models.connection import Connection
from app.models.oidc import OidcBrowserSession
from app.models.user import User
from app.services.connection_access import get_accessible_connection_or_404, require_connection_write_access
from app.services.oidc_browser_session import OidcBrowserSessionError, validate_browser_session
from app.services.system_settings import build_network_settings_read


def normalize_origin(origin: str | None) -> str | None:
    """Parse and canonicalize an HTTP(S) Origin header, rejecting paths or invalid forms."""
    if not origin:
        return None
    stripped = origin.strip()
    if not stripped:
        return None
    try:
        parts = urlsplit(stripped)
    except ValueError:
        return None
    scheme = parts.scheme.lower()
    if scheme not in {"http", "https"}:
        return None
    if parts.username or parts.password or parts.query or parts.fragment:
        return None
    if parts.path not in {"", "/"}:
        return None
    hostname = parts.hostname
    if not hostname:
        return None
    try:
        port = parts.port
    except ValueError:
        return None
    normalized_host = f"[{hostname.lower()}]" if ":" in hostname else hostname.lower()
    if port is None or (scheme == "http" and port == 80) or (scheme == "https" and port == 443):
        return f"{scheme}://{normalized_host}"
    return f"{scheme}://{normalized_host}:{port}"


def _allowed_origins_for_request(
    *,
    host_header: str | None,
    url_netloc: str | None,
    session: Session,
) -> set[str]:
    allowed: set[str] = set()
    if IS_DEVELOPMENT:
        for dev_origin in DEV_CORS_ORIGINS:
            normalized = normalize_origin(dev_origin)
            if normalized:
                allowed.add(normalized)

    public_url = build_network_settings_read(session).public_url
    if public_url:
        normalized_public = normalize_origin(public_url)
        if normalized_public:
            allowed.add(normalized_public)
        return allowed

    for raw_host in (host_header, url_netloc):
        if not raw_host:
            continue
        candidate_host = raw_host.strip()
        if not candidate_host or "/" in candidate_host:
            continue
        for scheme in ("http", "https"):
            normalized = normalize_origin(f"{scheme}://{candidate_host}")
            if normalized:
                allowed.add(normalized)
    return allowed


def validate_browser_origin(
    origin_header: str | None,
    *,
    host_header: str | None,
    url_netloc: str | None,
    session: Session,
) -> str:
    """Validate and return the normalized browser Origin header, raising HTTP 403 when disallowed."""
    normalized = normalize_origin(origin_header)
    if normalized is None:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"code": "origin_forbidden", "message": "A valid browser Origin header is required for transfers."},
        )
    allowed = _allowed_origins_for_request(host_header=host_header, url_netloc=url_netloc, session=session)
    if normalized not in allowed:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"code": "origin_forbidden", "message": "This browser origin is not authorized for transfers."},
        )
    return normalized


def build_share_concurrency_key(connection: Connection) -> str:
    """Return the normalized per-share concurrency key for an SMB connection."""
    return f"{connection.host.casefold()}:{connection.port}/{(connection.share_name or '').casefold()}"


@dataclass(frozen=True)
class TransferTicket:
    ticket_id: str
    origin: str
    connection_id: uuid.UUID
    share_key: str
    user_id: uuid.UUID
    token_version: int
    oidc_browser_session_id: uuid.UUID | None
    authentication_enforced: bool
    expires_at: float


class TransferTicketStore:
    """In-memory single-use ticket store with per-share concurrency admission."""

    def __init__(
        self,
        *,
        ticket_ttl_seconds: float = TICKET_TTL_SECONDS,
        max_pending_tickets: int = MAX_PENDING_TICKETS,
        max_active_per_share: int = MAX_ACTIVE_TRANSFERS_PER_SHARE,
        clock: Callable[[], float] = monotonic,
    ) -> None:
        self._lock = threading.Lock()
        self._tickets: dict[str, TransferTicket] = {}
        self._active_by_share: dict[str, int] = {}
        self._ticket_ttl_seconds = ticket_ttl_seconds
        self._max_pending_tickets = max_pending_tickets
        self._max_active_per_share = max_active_per_share
        self._clock = clock

    def _prune_expired_locked(self, now: float) -> None:
        expired = [ticket_id for ticket_id, ticket in self._tickets.items() if ticket.expires_at <= now]
        for ticket_id in expired:
            del self._tickets[ticket_id]

    def issue_ticket(
        self,
        *,
        origin: str,
        connection: Connection,
        authentication: BrowserAuthentication,
    ) -> TransferTicket:
        now = self._clock()
        share_key = build_share_concurrency_key(connection)
        with self._lock:
            self._prune_expired_locked(now)
            active = self._active_by_share.get(share_key, 0)
            pending_for_share = sum(1 for item in self._tickets.values() if item.share_key == share_key)
            if active + pending_for_share >= self._max_active_per_share:
                raise HTTPException(
                    status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                    detail={
                        "code": TRANSFER_CONCURRENCY_LIMIT_CODE,
                        "message": "Too many transfers are active on this share. Wait for a transfer to finish and retry.",
                    },
                    headers={"Retry-After": "2"},
                )
            if len(self._tickets) >= self._max_pending_tickets:
                raise HTTPException(
                    status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                    detail={
                        "code": TRANSFER_CONCURRENCY_LIMIT_CODE,
                        "message": "Transfer admission queue is full. Wait briefly and retry.",
                    },
                    headers={"Retry-After": "2"},
                )
            ticket_id = secrets.token_urlsafe(32)
            ticket = TransferTicket(
                ticket_id=ticket_id,
                origin=origin,
                connection_id=connection.id,
                share_key=share_key,
                user_id=authentication.user.id,
                token_version=authentication.user.token_version,
                oidc_browser_session_id=authentication.oidc_browser_session_id,
                authentication_enforced=authentication.authentication_enforced,
                expires_at=now + self._ticket_ttl_seconds,
            )
            self._tickets[ticket_id] = ticket
            return ticket

    def consume_ticket(
        self,
        ticket_id: str,
        *,
        connection_id: uuid.UUID,
        origin: str,
    ) -> tuple[TransferTicket, Callable[[], None]] | None:
        now = self._clock()
        with self._lock:
            self._prune_expired_locked(now)
            ticket = self._tickets.get(ticket_id)
            if ticket is None:
                return None
            if ticket.connection_id != connection_id or ticket.origin != origin:
                return None
            del self._tickets[ticket_id]
            self._active_by_share[ticket.share_key] = self._active_by_share.get(ticket.share_key, 0) + 1

        released = False

        def release_slot() -> None:
            nonlocal released
            with self._lock:
                if released:
                    return
                released = True
                remaining = self._active_by_share.get(ticket.share_key, 0) - 1
                if remaining <= 0:
                    self._active_by_share.pop(ticket.share_key, None)
                else:
                    self._active_by_share[ticket.share_key] = remaining

        return ticket, release_slot

    def active_count_for_share(self, share_key: str) -> int:
        with self._lock:
            return self._active_by_share.get(share_key, 0)

    def reset(self) -> None:
        with self._lock:
            self._tickets.clear()
            self._active_by_share.clear()


transfer_ticket_store = TransferTicketStore()


def reverify_live_transfer_authorization(
    session: Session,
    ticket: TransferTicket,
    *,
    target_path: str,
) -> tuple[User, Connection]:
    """Re-verify user status, token version, OIDC browser session, and SMB write access."""
    user = session.get(User, ticket.user_id)
    if user is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={"code": "auth_revoked", "message": "User account is no longer available. Sign in again."},
        )
    if ticket.authentication_enforced:
        if not user.is_active or is_user_expired(user) or user.token_version != ticket.token_version:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail={"code": "auth_revoked", "message": "Your session is no longer valid. Sign in again."},
            )
        if ticket.oidc_browser_session_id is not None:
            browser_session = session.get(OidcBrowserSession, ticket.oidc_browser_session_id)
            if browser_session is None:
                raise HTTPException(
                    status_code=status.HTTP_401_UNAUTHORIZED,
                    detail={"code": "oidc_reauthentication_required", "message": "OIDC sign-in is required."},
                )
            try:
                validate_browser_session(
                    session,
                    browser_session=browser_session,
                    expected_user_id=user.id,
                    allow_refresh_uncertain=True,
                )
            except OidcBrowserSessionError as error:
                raise HTTPException(
                    status_code=status.HTTP_401_UNAUTHORIZED,
                    detail={"code": "oidc_reauthentication_required", "message": "OIDC sign-in is required."},
                ) from error
        require_password_change_completed(
            BrowserAuthentication(
                user=user,
                token_version_current=True,
                oidc_browser_session_id=ticket.oidc_browser_session_id,
                authentication_enforced=True,
            ),
            session,
        )

    connection = get_accessible_connection_or_404(session, user, ticket.connection_id)
    require_connection_write_access(user, connection, action="transfer_destination", path=target_path)
    return user, connection
