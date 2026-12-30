"""Shared limits and request models for reading the notes of a folder."""

import json
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.core.search_scope import validate_directory_path

CONTRACT_PATHS = tuple(Path(__file__).resolve().parents[level] / "shared" / "note-scan" / "contract.json" for level in (3, 2))
CONTRACT_PATH = next((path for path in CONTRACT_PATHS if path.is_file()), CONTRACT_PATHS[0])
_LIMIT_NAMES = {
    "entries",
    "notes",
    "read_notes",
    "note_bytes",
    "list_batch_files",
    "named_folders",
    "concurrent_requests",
    "update_seconds",
    "stream_record_bytes",
}

ListReason = Literal[
    "complete",
    "partial",
    "no_vault",
    "entry_limit",
    "note_limit",
    "time_limit",
    "access_denied",
    "not_found",
    "access_lost",
    "source_failure",
]
ReadReason = Literal["complete", "time_limit", "access_lost", "source_failure"]
NoteError = Literal["not_found", "access_denied", "too_large", "not_utf8", "unreadable"]


def _load_contract() -> tuple[str, str, dict[str, int]]:
    document = json.loads(CONTRACT_PATH.read_text(encoding="utf-8"))
    if not isinstance(document, dict) or document.get("version") != 1:
        raise ValueError("Note scan contract version is unsupported. Restore the shared contract file.")
    limits = document.get("limits")
    names = (document.get("vault_folder"), document.get("note_extension"))
    if (
        not isinstance(limits, dict)
        or set(limits) != _LIMIT_NAMES
        or any(type(value) is not int or value < 1 for value in limits.values())
        or not all(isinstance(name, str) and name.startswith(".") for name in names)
    ):
        raise ValueError("Note scan contract is invalid. Restore the shared contract file.")
    return str(names[0]), str(names[1]), limits


VAULT_FOLDER, NOTE_EXTENSION, LIMITS = _load_contract()


def is_note(name: str) -> bool:
    return name.lower().endswith(NOTE_EXTENSION)


class _Request(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    version: Literal[1]


class NoteListRequest(_Request):
    """`path` is a note or a base. The scope is the vault around it, or its folder."""

    path: str = Field(min_length=1)
    require_vault: bool

    @field_validator("path")
    @classmethod
    def validate_path(cls, value: str) -> str:
        validate_directory_path(value)
        return value


class NoteReadRequest(_Request):
    paths: list[str] = Field(min_length=1, max_length=LIMITS["read_notes"])

    @field_validator("paths")
    @classmethod
    def validate_paths(cls, value: list[str]) -> list[str]:
        for path in value:
            validate_directory_path(path)
            *folders, name = path.split("/")
            if not is_note(name) or any(folder.startswith(".") for folder in folders):
                raise ValueError("Only Markdown files outside hidden folders can be read as notes.")
        if len(set(value)) != len(value):
            raise ValueError("Each note can be in a request only one time.")
        return value
