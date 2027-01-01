"""List the files of a vault or folder, and read the text of notes, through the safe SMB reader.

The browser parses the notes. This module sends only file facts and text. A result that is not complete always says so.
"""

import asyncio
import json
import logging
import threading
import time
from collections import defaultdict
from collections.abc import AsyncGenerator, AsyncIterator, Awaitable, Callable, Mapping
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from datetime import datetime
from math import ceil, inf
from typing import Any, NamedTuple

from smbprotocol.exceptions import SMBException, SMBOSError, SMBResponseException
from smbprotocol.header import NtStatus

from app.core.directory_index_contract import MAX_WIRE_INTEGER
from app.core.note_scan_contract import LIMITS, VAULT_FOLDER, NoteError, NoteListRequest, NoteReadRequest, is_note
from app.services.directory_traversal import (
    DirectoryBindingChangedError,
    DirectoryPipelineTransportError,
    DirectoryTraversalError,
    SmbDirectoryRead,
    SmbDirectoryRoot,
    SmbFileTooLargeError,
)
from app.services.filesystem_search_matching import NameMatcher
from app.services.filesystem_search_physical import PhysicalSearchEvent, PhysicalSearchOptions, search_physical
from app.services.note_scan_admission import NoteScanAdmission
from app.services.smb_source_worker import SmbSourceWorker, WorkerStopped
from app.storage.smb import SMB_READ_CHUNK_TIMEOUT_SECONDS, SMBBackend

logger = logging.getLogger(__name__)
READ_WORKERS = 8
END_RECORD = "end"
AUTHORIZATION_CHECK_SECONDS = 1.0
ADMISSION_POLL_SECONDS = 0.1
QUEUED_RECORDS = 4
PENDING_DIRECTORY_BYTES = 1024
# One thread for each request, and the threads that read its notes.
_scan_executor = ThreadPoolExecutor(max_workers=LIMITS["concurrent_requests"], thread_name_prefix="note-scan")
_read_executor = ThreadPoolExecutor(max_workers=LIMITS["concurrent_requests"] * READ_WORKERS, thread_name_prefix="note-read")
_admission = NoteScanAdmission(LIMITS["concurrent_requests"])

SOURCE_ERRORS = (OSError, SMBException, ValueError)


class _EndScan(Exception):
    def __init__(self, reason: str, path: str | None = None) -> None:
        self.reason = reason
        self.path = path


class _Record(NamedTuple):
    line: bytes
    is_last: bool


def _record(kind: str, **fields: object) -> _Record:
    line = json.dumps({"type": kind, **fields}, ensure_ascii=False, separators=(",", ":")).encode() + b"\n"
    return _Record(line, kind == END_RECORD)


def _time(value: datetime | None) -> str | None:
    return None if value is None else value.isoformat()


def _facts(size: int | None, created_at: datetime | None, modified_at: datetime | None) -> dict[str, object]:
    return {
        "size": size if size is not None and 0 <= size <= MAX_WIRE_INTEGER else None,
        "created_at": _time(created_at),
        "modified_at": _time(modified_at),
    }


def _error_code(error: Exception) -> NoteError | None:
    """Return the reason for one file or folder, or None if the complete source failed."""
    if isinstance(error, (DirectoryBindingChangedError, DirectoryPipelineTransportError, TimeoutError)):
        return None
    if isinstance(error, SmbFileTooLargeError):
        return "too_large"
    status = error.ntstatus if isinstance(error, SMBOSError) else error.status if isinstance(error, SMBResponseException) else None
    if isinstance(error, PermissionError) or status == NtStatus.STATUS_ACCESS_DENIED:
        return "access_denied"
    if isinstance(error, (FileNotFoundError, NotADirectoryError)) or status in (
        NtStatus.STATUS_OBJECT_NAME_NOT_FOUND,
        NtStatus.STATUS_OBJECT_PATH_NOT_FOUND,
        NtStatus.STATUS_NO_SUCH_FILE,
        NtStatus.STATUS_NOT_A_DIRECTORY,
        NtStatus.STATUS_DELETE_PENDING,
    ):
        return "not_found"
    if isinstance(error, ConnectionError):
        return None
    if isinstance(error, (DirectoryTraversalError, SMBResponseException, OSError, ValueError)):
        return "unreadable"
    return None


class _NoteScanWorker(SmbSourceWorker[_Record]):
    """Send the records of one request. The last record is always an `end` record, unless the user closed the request."""

    def __init__(self, backend: SMBBackend, authorize: Callable[[], Awaitable[bool]], release: Callable[[], None]) -> None:
        super().__init__(backend, authorize, _scan_executor, max_seconds=LIMITS["update_seconds"], queue_size=QUEUED_RECORDS)
        self._release_admission = release

    def start(self) -> None:
        self._task = asyncio.create_task(self._execute())

    def _failure(self) -> _Record:
        return self._end("source_failure")

    def _release(self) -> None:
        self._release_admission()

    def _end(self, reason: str, path: str | None = None) -> _Record:
        return _record(END_RECORD, reason=reason, path=path)

    def _scan(self, root: SmbDirectoryRoot, session: Mapping[str, Any]) -> _Record:
        raise NotImplementedError

    def _run(self, source_path: str, session: Mapping[str, Any]) -> None:
        root = SmbDirectoryRoot(source_path)
        try:
            end = self._scan(root, session)
        except _EndScan as result:
            end = self._end(result.reason, result.path)
        except WorkerStopped:
            return
        except Exception as error:
            logger.error("Reading notes failed (%s). Check source access and retry.", type(error).__name__)
            if isinstance(error, TimeoutError):
                # Late responses can still arrive, so the connection must not be used again.
                asyncio.run_coroutine_threadsafe(
                    self.backend._invalidate_pooled_connection("timeout during a note scan", abort=True), self._loop
                )
            end = self._end("source_failure")
        finally:
            try:
                root.close()
            except Exception as error:
                logger.error("Reading notes could not release its source handles (%s).", type(error).__name__)
        try:
            self._put(end)
        except WorkerStopped:
            pass

    async def records(self) -> AsyncIterator[bytes]:
        # A request can wait a long time for its place, so check the access before the first record.
        checked = -inf
        while True:
            now = time.monotonic()
            if now >= self.deadline:
                yield self._end("time_limit").line
                return
            if now - checked >= AUTHORIZATION_CHECK_SECONDS:
                if not await self.authorize():
                    yield self._end("access_lost").line
                    return
                checked = time.monotonic()
            try:
                record = await asyncio.wait_for(self._queue.get(), timeout=AUTHORIZATION_CHECK_SECONDS)
            except TimeoutError:
                continue
            yield record.line
            if record.is_last:
                return


class NoteListWorker(_NoteScanWorker):
    """Send the scope of a note or base, and then the facts of all files in it."""

    def __init__(
        self, request: NoteListRequest, backend: SMBBackend, authorize: Callable[[], Awaitable[bool]], release: Callable[[], None]
    ) -> None:
        super().__init__(backend, authorize, release)
        self.request = request

    def _inaccessible_parent(self, root: SmbDirectoryRoot, folder: str, session: Mapping[str, Any]) -> str:
        """Find the folder that denies access, so that the message can name it."""
        parts = folder.split("/") if folder else []
        for length in range(len(parts) + 1):
            parent = "/".join(parts[:length])
            try:
                root.read(parent, self._check, include_files=True, **session).close()
            except WorkerStopped:
                raise
            except Exception:
                return parent
        return folder

    def _find_scope(self, root: SmbDirectoryRoot, session: Mapping[str, Any]) -> tuple[str, bool]:
        folder = self.request.path.rpartition("/")[0]
        parts = folder.split("/") if folder else []
        try:
            reader = root.read(folder, self._check, include_files=True, **session)
            try:
                levels = reader.levels_to_parent_with_directory(VAULT_FOLDER, len(parts))
            finally:
                reader.close()
        except SOURCE_ERRORS as error:
            code = _error_code(error)
            if code == "access_denied":
                raise _EndScan("access_denied", self._inaccessible_parent(root, folder, session)) from error
            if code == "not_found":
                raise _EndScan("not_found", folder) from error
            raise
        if levels is None:
            if self.request.require_vault:
                raise _EndScan("no_vault")
            return folder, False
        return "/".join(parts[: len(parts) - levels]), True

    def _scan(self, root: SmbDirectoryRoot, session: Mapping[str, Any]) -> _Record:
        scope, vault = self._find_scope(root, session)
        self._put(_record("scope", version=1, path=scope, vault=vault))
        files: list[dict[str, object]] = []
        denied: list[str] = []
        failed: list[str] = []
        entries = 0
        notes = 0
        unsafe_names = 0

        def send_files() -> None:
            if files:
                self._put(_record("files", files=files))
                files.clear()

        def receive(event: PhysicalSearchEvent) -> None:
            nonlocal entries, notes, unsafe_names
            if event.kind == "issue":
                if event.issue == "unsafe_name":
                    unsafe_names += 1
                else:
                    (denied if event.issue == "access_denied" else failed).append(event.path)
                return
            entries += 1
            if entries > LIMITS["entries"]:
                raise _EndScan("entry_limit", scope)
            if event.kind != "file" or event.entry is None:
                return
            if is_note(event.path):
                notes += 1
                if notes > LIMITS["notes"]:
                    raise _EndScan("note_limit", scope)
            files.append({"path": event.path, **_facts(event.entry.size, event.entry.created_at, event.entry.modified_at)})
            if len(files) >= LIMITS["list_batch_files"]:
                send_files()

        options = PhysicalSearchOptions(
            scope,
            "recursive",
            "all",
            False,
            NameMatcher("*", case_sensitive=False),
            skip_dot_directories=True,
            maximum_pending_bytes=LIMITS["entries"] * PENDING_DIRECTORY_BYTES,
        )
        try:
            summary = search_physical(root, options, session, self._check, receive)
        except _EndScan:
            send_files()
            raise
        except SOURCE_ERRORS as error:
            code = _error_code(error)
            if code in ("access_denied", "not_found"):
                raise _EndScan(code, scope) from error
            raise
        send_files()
        named = LIMITS["named_folders"]
        return _record(
            END_RECORD,
            # A folder without access is a stable result. After another error, files can be missing by accident.
            reason="entry_limit" if summary.queue_limit_reached else "partial" if failed else "complete",
            path=scope,
            denied_folders=denied[:named],
            denied_folder_count=len(denied),
            failed_folders=failed[:named],
            failed_folder_count=len(failed),
            unsafe_name_count=unsafe_names,
        )


class NoteReadWorker(_NoteScanWorker):
    """Send the text and the facts of the notes that the browser names, in any order."""

    def __init__(
        self, request: NoteReadRequest, backend: SMBBackend, authorize: Callable[[], Awaitable[bool]], release: Callable[[], None]
    ) -> None:
        super().__init__(backend, authorize, release)
        self.request = request

    def _read_note(self, parent: SmbDirectoryRead, path: str, session: Mapping[str, Any]) -> _Record:
        try:
            content = parent.read_small_file(
                path.rpartition("/")[2],
                None,
                maximum=LIMITS["note_bytes"],
                expected_size=None,
                timeout=SMB_READ_CHUNK_TIMEOUT_SECONDS,
                **session,
            )
            facts = _facts(content.size, content.created_at, content.modified_at)
            try:
                return _record("note", path=path, text=content.data.decode("utf-8"), **facts)
            except UnicodeDecodeError:
                return _record("note_error", path=path, error="not_utf8", **facts)
        except SOURCE_ERRORS as error:
            code = _error_code(error)
            if code is None:
                raise
            return _record("note_error", path=path, error=code)

    def _read_folder(
        self, root: SmbDirectoryRoot, folder: str, paths: list[str], session: Mapping[str, Any], check: Callable[[], None]
    ) -> None:
        try:
            parent = root.read(folder, check, full_root_check=False, include_files=True, **session)
        except SOURCE_ERRORS as error:
            code = _error_code(error)
            if code is None:
                raise
            for path in paths:
                self._put(_record("note_error", path=path, error=code))
            return
        try:
            for path in paths:
                check()
                self._put(self._read_note(parent, path, session))
        finally:
            parent.close()

    def _scan(self, root: SmbDirectoryRoot, session: Mapping[str, Any]) -> _Record:
        # The first read pins the source root. After that, the threads can share it.
        root.read("", self._check, include_files=True, **session).close()
        folders: dict[str, list[str]] = defaultdict(list)
        for path in self.request.paths:
            folders[path.rpartition("/")[0]].append(path)
        # Opening a folder needs several requests, so a thread reads several notes of it. A large folder uses more threads.
        size = max(1, ceil(len(self.request.paths) / READ_WORKERS))
        parts = [(folder, paths[start : start + size]) for folder, paths in folders.items() for start in range(0, len(paths), size)]
        queue = iter(parts)
        source_failed = threading.Event()

        def check() -> None:
            self._check()
            if source_failed.is_set():
                raise WorkerStopped()

        def submit(places: int) -> set[Future[None]]:
            next_parts = zip(range(places), queue)
            return {_read_executor.submit(self._read_folder, root, folder, paths, session, check) for _place, (folder, paths) in next_parts}

        active = submit(READ_WORKERS)
        failure: BaseException | None = None
        while active:
            finished, active = wait(active, return_when=FIRST_COMPLETED)
            failure = failure or next((error for future in finished if (error := future.exception()) is not None), None)
            if failure is None:
                active |= submit(len(finished))
            else:
                # The other threads must not read the rest of their notes from a source that failed.
                source_failed.set()
        if failure is not None:
            raise failure
        return self._end("complete")


async def stream_note_scan(create: Callable[[Callable[[], None]], _NoteScanWorker], key: object) -> AsyncGenerator[bytes]:
    """Wait for a free place, run the worker, and stop it when the response ends."""
    ticket = _admission.enter(key)
    try:
        release = ticket.try_start()
        if release is None:
            yield _record("waiting").line
            while (release := ticket.try_start()) is None:
                await asyncio.sleep(ADMISSION_POLL_SECONDS)
    finally:
        ticket.leave()
    try:
        worker = create(release)
        worker.start()
    except BaseException:
        release()
        raise
    try:
        async for record in worker.records():
            yield record
    finally:
        worker.stop()
