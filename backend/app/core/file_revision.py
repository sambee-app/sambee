"""Identify the version of a file, so that a save does not overwrite the changes of another program."""

from datetime import datetime
from typing import Final

FILE_REVISION_HEADER: Final[str] = "X-Sambee-File-Revision"
_MICROSECONDS_PER_SECOND: Final[int] = 1_000_000


def file_revision(modified_at: datetime | None, size: int | None) -> str | None:
    """Combine the modified time and the size. Clients only compare the result, and must not parse it."""

    if modified_at is None or size is None:
        return None
    return f"{round(modified_at.timestamp() * _MICROSECONDS_PER_SECOND)}-{size}"
