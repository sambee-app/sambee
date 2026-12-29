"""Endpoints that list the files of a vault or folder, and read the text of its notes, for SMB connections."""

import uuid

from fastapi import APIRouter, Depends
from fastapi.responses import StreamingResponse
from sqlmodel import Session

from app.api._smb_helpers import build_smb_backend
from app.api._source_stream import NDJSON_MEDIA_TYPE, STREAM_HEADERS, create_source_authorizer, require_smb_source
from app.core.note_scan_contract import NoteListRequest, NoteReadRequest
from app.core.security import get_current_user_with_auth_check, oauth2_scheme_optional
from app.db.database import get_session
from app.models.user import User
from app.services.note_scan import NoteListWorker, NoteReadWorker, stream_note_scan

router = APIRouter()


@router.post("/{connection_id}/note-list/v1")
async def list_notes(
    connection_id: uuid.UUID,
    body: NoteListRequest,
    current_user: User = Depends(get_current_user_with_auth_check),
    token: str | None = Depends(oauth2_scheme_optional),
    session: Session = Depends(get_session),
) -> StreamingResponse:
    """Find the vault or folder of a file, and stream the facts of all files in it."""
    connection = require_smb_source(session, current_user, connection_id, [body.path])
    backend = build_smb_backend(connection)
    authorize = create_source_authorizer(session, current_user, token, connection)
    records = stream_note_scan(lambda release: NoteListWorker(body, backend, authorize, release), (current_user.id, connection_id))
    return StreamingResponse(records, media_type=NDJSON_MEDIA_TYPE, headers=STREAM_HEADERS)


@router.post("/{connection_id}/note-read/v1")
async def read_notes(
    connection_id: uuid.UUID,
    body: NoteReadRequest,
    current_user: User = Depends(get_current_user_with_auth_check),
    token: str | None = Depends(oauth2_scheme_optional),
    session: Session = Depends(get_session),
) -> StreamingResponse:
    """Stream the text and the facts of the notes that the browser names."""
    connection = require_smb_source(session, current_user, connection_id, body.paths)
    backend = build_smb_backend(connection)
    authorize = create_source_authorizer(session, current_user, token, connection)
    records = stream_note_scan(lambda release: NoteReadWorker(body, backend, authorize, release), (current_user.id, connection_id))
    return StreamingResponse(records, media_type=NDJSON_MEDIA_TYPE, headers=STREAM_HEADERS)
