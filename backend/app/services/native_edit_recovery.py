"""Durable recovery for native-edit state interrupted before an SMB rename."""

from datetime import datetime, timezone

from sqlmodel import Session, select

from app.core.native_edit_contract import NativeEditReceiptOutcome, NativeEditSaveState
from app.models.native_edit import NativeEditPublicationReceipt, NativeEditSaveIntent


def recover_interrupted_native_edit_saves(session: Session) -> int:
    """Confirm staging interruptions as not published when the process restarts."""

    interrupted = session.exec(select(NativeEditSaveIntent).where(NativeEditSaveIntent.state == NativeEditSaveState.STREAMING)).all()
    now = datetime.now(timezone.utc)
    for intent in interrupted:
        receipt = session.exec(select(NativeEditPublicationReceipt).where(NativeEditPublicationReceipt.save_id == intent.save_id)).first()
        if receipt is None:
            session.add(
                NativeEditPublicationReceipt(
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
                    failure_code="staging_interrupted",
                    failure_message="The server restarted before the protected rename was durably dispatched",
                    completed_at=now,
                )
            )
        intent.state = NativeEditSaveState.FAILED
        intent.failure_code = "staging_interrupted"
        intent.failure_message = "The server restarted before the protected rename was durably dispatched"
        intent.failure_retryable = True
        intent.completed_at = now
        intent.updated_at = now
        session.add(intent)
    if interrupted:
        session.commit()
    return len(interrupted)
