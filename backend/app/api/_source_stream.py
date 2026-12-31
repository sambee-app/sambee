"""Shared parts of the endpoints that stream results from an SMB source."""

import asyncio
import logging
import uuid
import zlib
from collections.abc import AsyncGenerator, AsyncIterator, Awaitable, Callable
from contextlib import aclosing
from typing import Any

from fastapi import HTTPException, status
from sqlalchemy.exc import SQLAlchemyError
from sqlmodel import Session

from app.core.security import get_current_browser_authentication_with_auth_check
from app.models.connection import Connection
from app.models.user import User
from app.services.connection_access import get_accessible_connection_or_404
from app.services.directory_traversal import DirectoryTraversalError, validate_smb_search_path

logger = logging.getLogger(__name__)
NDJSON_MEDIA_TYPE = "application/x-ndjson"
STREAM_HEADERS = {"Cache-Control": "no-store", "X-Accel-Buffering": "no"}
GZIP_HEADERS = {"Content-Encoding": "gzip", "Vary": "Accept-Encoding"}
GZIP_WINDOW_BITS = 16 + zlib.MAX_WBITS  # 16 selects the gzip format.


async def gzip_stream(chunks: AsyncGenerator[bytes]) -> AsyncIterator[bytes]:
    """Compress a stream. The client can read each chunk immediately, because the compressor keeps nothing back."""
    # The fastest level needs a third of the time of the default level, and the result is only slightly larger.
    compressor = zlib.compressobj(level=zlib.Z_BEST_SPEED, wbits=GZIP_WINDOW_BITS)
    # If the client disconnects, the source must stop immediately.
    async with aclosing(chunks):
        async for chunk in chunks:
            yield compressor.compress(chunk) + compressor.flush(zlib.Z_SYNC_FLUSH)
    yield compressor.flush()


def _source_revision(connection: Connection) -> tuple[object, ...]:
    return (
        connection.host,
        connection.port,
        connection.share_name,
        connection.username,
        connection.password_encrypted,
        connection.path_prefix,
        connection.scope,
        connection.owner_user_id,
        connection.type,
    )


def require_smb_source(session: Session, user: User, connection_id: uuid.UUID, paths: list[str]) -> Connection:
    """Return the connection if the user can access it, and if the safe reader can use the paths."""
    connection = get_accessible_connection_or_404(session, user, connection_id)
    if connection.type != "smb" or not connection.share_name:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail="Select an SMB share and try again.")
    prefix = (connection.path_prefix or "").replace("\\", "/").strip("/")
    try:
        for path in paths:
            validate_smb_search_path(path)
            validate_smb_search_path("/".join(part for part in (prefix, path) if part))
    except (ValueError, DirectoryTraversalError) as error:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=str(error)) from error
    return connection


def create_source_authorizer(session: Session, user: User, token: str | None, connection: Connection) -> Callable[[], Awaitable[bool]]:
    """Return a check for a running stream: the account is still signed in, and the source is still the same."""
    bind: Any = session.get_bind()
    account_id = user.id
    connection_id = connection.id
    revision = _source_revision(connection)

    async def check_authorization() -> bool:
        try:
            with Session(bind) as check_session:
                authentication = await get_current_browser_authentication_with_auth_check(token, check_session)
                if authentication.user.id != account_id:
                    return False
                current = get_accessible_connection_or_404(check_session, authentication.user, connection_id)
                return _source_revision(current) == revision
        except HTTPException:
            return False
        except SQLAlchemyError:
            logger.exception("Could not verify the authorization of a stream. The stream was stopped.")
            return False
        except Exception:
            logger.exception("The authorization of a stream failed unexpectedly. The stream was stopped.")
            return False

    async def authorize() -> bool:
        return await asyncio.to_thread(lambda: asyncio.run(check_authorization()))

    return authorize
