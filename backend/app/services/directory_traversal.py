"""Handle-bound SMB directory reads without automatic DFS redirection."""

import logging
import time
from codecs import decode
from collections.abc import Callable, Generator, Iterator
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import PureWindowsPath
from struct import error as StructError
from struct import unpack_from
from threading import RLock
from typing import Any
from uuid import UUID

from smbclient._io import SMBFileIO, SMBFileTransaction, query_info
from smbclient._pool import get_smb_tree
from smbprotocol.exceptions import EndOfFile, NoMoreFiles, NoSuchFile, SMBException, SMBResponseException
from smbprotocol.file_info import FileAllInformation, FileFsVolumeInformation, FileInformationClass, FileInternalInformation
from smbprotocol.header import NtStatus
from smbprotocol.open import (
    CreateDisposition,
    CreateOptions,
    DirectoryAccessMask,
    FileAttributes,
    FilePipePrinterAccessMask,
    ImpersonationLevel,
    Open,
    QueryDirectoryFlags,
    ShareAccess,
    SMB2QueryDirectoryResponse,
    SMB2QueryInfoRequest,
    SMB2QueryInfoResponse,
    SMB2ReadResponse,
)

from app.core.directory_index_contract import DIRECTORY_INDEX_CONTRACT
from app.services.directory_index import validate_directory_path
from app.storage.smb_pool import SMB_CREDIT_BYTES

DIRECTORY_READ_BUFFER_BYTES = 64 * 1024
SCAN_QUERY_BUFFER_MAX_BYTES = DIRECTORY_INDEX_CONTRACT.limits["scan_query_buffer_max_bytes"]
COMPOUND_FIXED_CREDITS = 3
COMPOUND_DIRECTORY_QUERIES = 2
SCAN_PIPELINE_DEPTH = DIRECTORY_INDEX_CONTRACT.limits["scan_pipeline_depth"]
SCAN_CREDIT_RESERVE = DIRECTORY_INDEX_CONTRACT.limits["scan_credit_reserve"]
SMALL_READ_CHUNK_BYTES = 1024 * 1024
# Credits for eight parallel reads of small files. Each one needs a credit for open, facts, data, and close.
SMALL_READ_CREDIT_TARGET = 8 * 4
MAX_SOURCE_DEPTH = DIRECTORY_INDEX_CONTRACT.limits["max_source_depth"]
MAX_SOURCE_PATH_BYTES = DIRECTORY_INDEX_CONTRACT.limits["max_source_path_bytes"]
SOURCE_BINDING_ERROR = "Directory source binding changed or is unsupported. Reconnect the source and retry verification."
TRAVERSAL_LIMIT_ERROR = (
    "Directory path exceeds the supported traversal bounds. Shorten the path or reduce nesting, then reconnect the source."
)
UNSAFE_COMPONENT_CHARACTERS = frozenset('\\/:*?"<>|')
SMB_UNAVAILABLE_FILE_IDS = frozenset((0, 0xFFFFFFFFFFFFFFFF))
OPTIONAL_INFORMATION_UNAVAILABLE = frozenset(
    (NtStatus.STATUS_INVALID_INFO_CLASS, NtStatus.STATUS_NOT_SUPPORTED, NtStatus.STATUS_INVALID_PARAMETER)
)
logger = logging.getLogger(__name__)
DIRECTORY_NEXT_OFFSET = 0
DIRECTORY_CREATION_TIME_OFFSET = 8
DIRECTORY_LAST_WRITE_TIME_OFFSET = 24
DIRECTORY_END_OF_FILE_OFFSET = 40
DIRECTORY_ATTRIBUTES_OFFSET = 56
DIRECTORY_NAME_LENGTH_OFFSET = 60
DIRECTORY_FILE_ID_OFFSET = 72
DIRECTORY_NAME_OFFSET = 80
DIRECTORY_RECORD_ALIGNMENT = 8
UTF16_CODE_UNIT_BYTES = 2
FILETIME_EPOCH = datetime(1601, 1, 1, tzinfo=UTC)
FILETIME_TICKS_PER_MICROSECOND = 10


class DirectoryTraversalError(OSError):
    """The directory source cannot establish safe traversal."""


class DirectoryBindingChangedError(DirectoryTraversalError):
    """The pinned source root cannot be reused."""


class DirectoryPipelineTimeout(TimeoutError):
    """In-flight scan responses require retirement of their connection generation."""


class DirectoryPipelineTransportError(ConnectionError):
    """A failed compound send can leave partially admitted requests on the connection."""


class SmbFileTooLargeError(DirectoryTraversalError):
    """The file is larger than the limit of the caller."""


def _validate_traversal_path(path: str) -> None:
    if (
        len(path) > MAX_SOURCE_PATH_BYTES
        or len(path.encode("utf-8")) > MAX_SOURCE_PATH_BYTES
        or (bool(path) and path.count("/") >= MAX_SOURCE_DEPTH)
    ):
        raise DirectoryTraversalError(TRAVERSAL_LIMIT_ERROR)


def _component(name: str) -> None:
    validate_directory_path(name)
    if any(character in UNSAFE_COMPONENT_CHARACTERS or ord(character) < 32 for character in name) or name.endswith((".", " ")):
        raise DirectoryTraversalError("Directory name cannot be read safely through SMB. Rename the entry and retry verification.")


def validate_smb_search_path(path: str) -> None:
    """Reject paths the safe SMB reader cannot traverse before starting a worker."""
    _validate_traversal_path(path)
    if path:
        validate_directory_path(path)
        for component in path.split("/"):
            _component(component)


@dataclass(frozen=True)
class SmbDirectoryIdentity:
    server_guid: UUID
    session_id: int
    tree_id: int
    volume_serial: int | None
    volume_created: datetime | None
    file_id: int
    native_name: str

    def same_binding(self, other: "SmbDirectoryIdentity") -> bool:
        return (
            self.session_id,
            self.tree_id,
            self.native_name,
        ) == (
            other.session_id,
            other.tree_id,
            other.native_name,
        ) and (self.file_id in SMB_UNAVAILABLE_FILE_IDS or other.file_id in SMB_UNAVAILABLE_FILE_IDS or self.file_id == other.file_id)


@dataclass(frozen=True)
class SmbDirectoryEntryInformation:
    file_attributes: int


@dataclass(frozen=True)
class SmbDirectoryEntry:
    name: str | None
    smb_info: SmbDirectoryEntryInformation
    file_id: bytes | None = None
    size: int | None = None
    modified_at: datetime | None = None
    created_at: datetime | None = None


@dataclass(frozen=True)
class SmbFileContent:
    """The complete content of a small file. The facts are from the same handle, and from before the read."""

    data: bytes
    size: int
    created_at: datetime | None
    modified_at: datetime | None


@dataclass(frozen=True)
class SmbDirectoryBatch:
    """A nonempty wire batch can contain no directory entries."""

    entries: tuple[SmbDirectoryEntry, ...]

    def __iter__(self) -> Iterator[SmbDirectoryEntry]:
        return iter(self.entries)


def _filetime(ticks: int) -> datetime | None:
    """Convert times in one place, so that a listing and a file read give equal values for an unchanged file."""
    try:
        return FILETIME_EPOCH + timedelta(microseconds=ticks // FILETIME_TICKS_PER_MICROSECOND)
    except OverflowError:
        return None


def parse_directory_records(data: bytes, *, include_files: bool = False) -> SmbDirectoryBatch:
    """Read FILE_ID_FULL_DIRECTORY_INFORMATION without copying buffer tails."""
    view = memoryview(data)
    offset = 0
    entries = []
    while True:
        if len(view) - offset < DIRECTORY_NAME_OFFSET:
            raise DirectoryTraversalError("Directory record header is truncated. Retry source verification.")
        next_offset = unpack_from("<I", view, offset + DIRECTORY_NEXT_OFFSET)[0]
        attributes = unpack_from("<I", view, offset + DIRECTORY_ATTRIBUTES_OFFSET)[0]
        name_length = unpack_from("<I", view, offset + DIRECTORY_NAME_LENGTH_OFFSET)[0]
        file_id = unpack_from("<Q", view, offset + DIRECTORY_FILE_ID_OFFSET)[0]
        end = offset + next_offset if next_offset else len(view)
        if next_offset and (
            next_offset < DIRECTORY_NAME_OFFSET or next_offset % DIRECTORY_RECORD_ALIGNMENT or end > len(view) - DIRECTORY_NAME_OFFSET
        ):
            raise DirectoryTraversalError("Directory record offset is outside the response bounds or unaligned. Retry source verification.")
        name_start = offset + DIRECTORY_NAME_OFFSET
        if name_length > end - name_start:
            raise DirectoryTraversalError("Directory record name exceeds its record bounds. Retry source verification.")
        is_directory = bool(attributes & FileAttributes.FILE_ATTRIBUTE_DIRECTORY)
        if is_directory or (include_files and not attributes & FileAttributes.FILE_ATTRIBUTE_REPARSE_POINT):
            if name_length % UTF16_CODE_UNIT_BYTES:
                raise DirectoryTraversalError("Directory record name has an odd UTF-16 length. Retry source verification.")
            name: str | None
            try:
                name = decode(view[name_start : name_start + name_length], "utf-16-le", errors="strict")
                if name not in (".", ".."):
                    _component(name)
                else:
                    name = None
                    if not next_offset:
                        break
                    offset = end
                    continue
            except (UnicodeError, ValueError, DirectoryTraversalError):
                name = None
            expected_id = None if file_id in SMB_UNAVAILABLE_FILE_IDS else file_id.to_bytes(8, "little")
            size = None
            modified_at = None
            created_at = None
            if not is_directory:
                # Invalid optional metadata is reported as unknown so one entry cannot hide its siblings.
                end_of_file = unpack_from("<q", view, offset + DIRECTORY_END_OF_FILE_OFFSET)[0]
                size = end_of_file if end_of_file >= 0 else None
                modified_at = _filetime(unpack_from("<Q", view, offset + DIRECTORY_LAST_WRITE_TIME_OFFSET)[0])
                created_at = _filetime(unpack_from("<Q", view, offset + DIRECTORY_CREATION_TIME_OFFSET)[0])
            entries.append(SmbDirectoryEntry(name, SmbDirectoryEntryInformation(attributes), expected_id, size, modified_at, created_at))
        if not next_offset:
            break
        offset = end
    return SmbDirectoryBatch(tuple(entries))


def _receive_directory(connection: Any, request: Any, *, include_files: bool = False) -> SmbDirectoryBatch:
    response = connection.receive(request)
    parsed = SMB2QueryDirectoryResponse()
    try:
        parsed.unpack(response["data"].get_value())
    except (StructError, ValueError) as error:
        raise DirectoryTraversalError("Directory query response is truncated. Retry source verification.") from error
    return parse_directory_records(parsed["buffer"].get_value(), include_files=include_files)


def _directory_tree(path: str, **session: Any) -> tuple[Any, str]:
    requested = PureWindowsPath(path)
    tree, native_path = get_smb_tree(path, **session)
    if (
        not requested.is_absolute()
        or not requested.drive.startswith("\\\\")
        or tree.is_dfs_share is not False
        or PureWindowsPath(tree.share_name) != PureWindowsPath(requested.drive)
        or native_path != "\\".join(requested.parts[1:])
    ):
        raise DirectoryTraversalError(SOURCE_BINDING_ERROR)
    return tree, native_path


@dataclass(frozen=True)
class _SmbVolumeInformation:
    tree: Any
    connection: Any
    session_id: int
    tree_id: int
    serial: int | None
    created: datetime | None

    def matches(self, tree: Any) -> bool:
        return (
            self.tree is tree
            and self.connection is tree.session.connection
            and self.session_id == tree.session.session_id
            and self.tree_id == tree.tree_connect_id
        )


class SmbDirectoryIo:
    """Count scan-owned request groups, including failed send attempts."""

    def __init__(self) -> None:
        self._round_trips = 0
        self._lock = RLock()

    @property
    def round_trips(self) -> int:
        with self._lock:
            return self._round_trips

    def record_request(self) -> None:
        with self._lock:
            self._round_trips += 1


class SmbDirectoryHandle:
    """Own one no-follow handle; disconnected handles cannot reopen themselves."""

    def __init__(
        self,
        path: str,
        check: Callable[[], None],
        *,
        capabilities: dict[str, bool] | None = None,
        volume_cache: dict[int, _SmbVolumeInformation] | None = None,
        io: SmbDirectoryIo | None = None,
        **session: Any,
    ) -> None:
        check()
        self._capabilities = capabilities if capabilities is not None else {}
        self._volume_cache = volume_cache if volume_cache is not None else {}
        self._io = io if io is not None else SmbDirectoryIo()
        tree, native_path = _directory_tree(path, **session)
        self.fd = Open(tree, native_path)
        try:
            self._io.record_request()
            self.fd.create(
                ImpersonationLevel.Impersonation,
                DirectoryAccessMask.FILE_LIST_DIRECTORY | DirectoryAccessMask.FILE_READ_ATTRIBUTES,
                FileAttributes.FILE_ATTRIBUTE_DIRECTORY,
                ShareAccess.FILE_SHARE_READ | ShareAccess.FILE_SHARE_WRITE,
                CreateDisposition.FILE_OPEN,
                CreateOptions.FILE_DIRECTORY_FILE | CreateOptions.FILE_OPEN_REPARSE_POINT,
            )
            check()
            if self.fd.file_attributes & FileAttributes.FILE_ATTRIBUTE_REPARSE_POINT:
                raise DirectoryTraversalError(SOURCE_BINDING_ERROR)
        except BaseException:
            try:
                if not self.closed:
                    self.close()
            except Exception as error:
                logger.warning("Directory handle cleanup failed (%s).", type(error).__name__)
            raise

    @property
    def closed(self) -> bool:
        return not self.fd.connected

    @property
    def name(self) -> str:
        return "Directory index source"

    def open(self, **kwargs: Any) -> None:
        raise DirectoryTraversalError(SOURCE_BINDING_ERROR)

    def close(self) -> None:
        if not self.closed:
            self._io.record_request()
        self.fd.close()

    def identity(self, check: Callable[[], None]) -> SmbDirectoryIdentity:
        check()
        with SMBFileTransaction(self) as transaction:
            query_info(transaction, FileAllInformation, output_buffer_length=DIRECTORY_READ_BUFFER_BYTES)
            self._io.record_request()
        check()
        (information,) = transaction.results
        tree = self.fd.tree_connect
        cached_volume = self._volume_cache.get(id(tree))
        volume_serial = None
        volume_created = None
        if cached_volume is not None and cached_volume.matches(tree):
            volume_serial = cached_volume.serial
            volume_created = cached_volume.created
        elif self._capabilities.get("volume_information", True):
            try:
                with SMBFileTransaction(self) as volume_transaction:
                    query_info(volume_transaction, FileFsVolumeInformation, output_buffer_length=DIRECTORY_READ_BUFFER_BYTES)
                    self._io.record_request()
                (volume,) = volume_transaction.results
                volume_serial = volume["volume_serial_number"].get_value()
                volume_created = volume["volume_creation_time"].get_value()
            except SMBResponseException as error:
                if error.status not in OPTIONAL_INFORMATION_UNAVAILABLE:
                    raise
            check()
            self._volume_cache[id(tree)] = _SmbVolumeInformation(
                tree,
                tree.session.connection,
                tree.session.session_id,
                tree.tree_connect_id,
                volume_serial,
                volume_created,
            )
        check()
        internal = information["internal_information"].get_value()
        name = information["name_information"].get_value()
        standard = information["standard_information"].get_value()
        basic = information["basic_information"].get_value()
        tree = self.fd.tree_connect
        server_guid = self.fd.connection.server_guid
        native_name = name["file_name"].get_value()
        numbers = (
            tree.session.session_id,
            tree.tree_connect_id,
            internal["index_number"].get_value(),
        )
        if (
            self.closed
            or tree.is_dfs_share is not False
            or not standard["directory"].get_value()
            or standard["delete_pending"].get_value()
            or basic["file_attributes"].get_value() & FileAttributes.FILE_ATTRIBUTE_REPARSE_POINT
            or not isinstance(server_guid, UUID)
            or any(type(value) is not int for value in numbers)
            or not isinstance(native_name, str)
            or not native_name.startswith("\\")
            or native_name.startswith("\\\\")
        ):
            raise DirectoryTraversalError(SOURCE_BINDING_ERROR)
        _validate_traversal_path(native_name.replace("\\", "/").lstrip("/"))
        native_name.encode("utf-16-le", errors="strict")
        for component in native_name.split("\\")[1:]:
            if component:
                _component(component)
            elif native_name != "\\":
                raise DirectoryTraversalError(SOURCE_BINDING_ERROR)
        return SmbDirectoryIdentity(server_guid, numbers[0], numbers[1], volume_serial, volume_created, numbers[2], native_name)

    def records(
        self, check: Callable[[], None], *, pattern: str = "*", include_files: bool = False
    ) -> Generator[SmbDirectoryEntry, None, None]:
        flags = QueryDirectoryFlags.SMB2_RESTART_SCANS | QueryDirectoryFlags.SMB2_REOPEN
        while True:
            check()
            if self.closed:
                raise DirectoryTraversalError(SOURCE_BINDING_ERROR)
            connection = self.fd.connection
            maximum = min(connection.max_transact_size, SCAN_QUERY_BUFFER_MAX_BYTES)
            if connection.supports_multi_credit:
                with connection.sequence_lock:
                    available = connection.sequence_window["high"] - connection.sequence_window["low"]
                maximum = min(maximum, max(1, available - SCAN_CREDIT_RESERVE) * SMB_CREDIT_BYTES)
            else:
                maximum = min(maximum, SMB_CREDIT_BYTES)
            try:
                self._io.record_request()
                query, _receive = self.fd.query_directory(
                    pattern,
                    FileInformationClass.FILE_ID_FULL_DIRECTORY_INFORMATION,
                    flags=flags,
                    max_output=maximum,
                    send=False,
                )
                tree = self.fd.tree_connect
                request = connection.send(query, tree.session.session_id, tree.tree_connect_id)
                receiver = _NoFollowConnection(connection)
                records = (
                    _receive_directory(receiver, request, include_files=True) if include_files else _receive_directory(receiver, request)
                )
            except (NoMoreFiles, NoSuchFile):
                check()
                return
            check()
            if not records:
                raise DirectoryTraversalError("Directory enumeration made no progress. Reconnect the source and retry verification.")
            flags = 0
            for record in records:
                check()
                yield record


class SmbDirectoryRead(Iterator[SmbDirectoryEntry]):
    """Own a checked listing and any handles retained through scan and pruning."""

    def __init__(
        self,
        handles: list[SmbDirectoryHandle],
        identities: list[SmbDirectoryIdentity],
        check: Callable[[], None],
        *,
        retained: int = 0,
        safe_child_lookup: Callable[[str], bool] | None = None,
        local_verify: Callable[[], None] | None = None,
        include_files: bool = False,
    ) -> None:
        self._handles = handles
        self._identities = identities
        self._check = check
        self._retained = retained
        self._safe_child_lookup = safe_child_lookup
        self._local_verify = local_verify
        self._include_files = include_files
        self._records = handles[-1].records(check, include_files=True) if include_files else handles[-1].records(check)

    def __next__(self) -> SmbDirectoryEntry:
        while True:
            record = next(self._records)
            if record.name is not None:
                parent = self._identities[-1].native_name.replace("\\", "/").lstrip("/")
                try:
                    _validate_traversal_path(f"{parent}/{record.name}" if parent else record.name)
                except DirectoryTraversalError:
                    return SmbDirectoryEntry(None, record.smb_info)
            return record

    def verify_file_id(self, expected: bytes) -> None:
        self._check()
        if not self._identities or self._identities[-1].file_id.to_bytes(8, "little") != expected:
            raise DirectoryTraversalError("Directory FileId changed. Retry verification of its parent.")

    def verify(self) -> None:
        self._check()
        if self._local_verify is not None:
            self._local_verify()
            return
        if not self._handles or not self._handles[-1].identity(self._check).same_binding(self._identities[-1]):
            raise DirectoryTraversalError(SOURCE_BINDING_ERROR)

    def compound_for_search(self, *, timeout: float) -> "SmbDirectoryRead":
        """Use a compound listing while this read keeps the ancestor handles pinned."""
        if not self._include_files or not self._handles or not self._identities:
            raise DirectoryTraversalError("Search requires a pinned directory reader with file reporting enabled.")
        identity = self._identities[-1]
        if identity.file_id in SMB_UNAVAILABLE_FILE_IDS:
            return self
        self.verify()
        handle = self._handles[-1]
        compound = SmbCompoundDirectoryReader(
            handle.fd.tree_connect,
            identity.native_name.lstrip("\\"),
            identity.file_id.to_bytes(8, "little"),
            self._check,
            credit_reserve=SCAN_CREDIT_RESERVE,
            timeout=timeout,
            fallback=lambda: self,
            io=handle._io,
            include_files=True,
        )
        return compound.result()

    def _child_file(self, name: str) -> tuple[Any, str]:
        _component(name)
        if not self._include_files or not self._handles or not self._identities:
            raise DirectoryTraversalError("Search requires a pinned parent directory.")
        native_parent = self._identities[-1].native_name.lstrip("\\")
        return self._handles[-1].fd.tree_connect, f"{native_parent}\\{name}" if native_parent else name

    def read_small_file(
        self, name: str, expected_id: bytes | None, *, maximum: int, expected_size: int | None, timeout: float, **session: Any
    ) -> SmbFileContent:
        """Read a regular file of the pinned parent directory in one request, without following redirects.

        The pinned handles deny delete access, so nobody can move the parent directory during the read. The server
        also returns the path of the opened handle, which must be the expected path. Thus, the parent does not need
        a check before and after each file.

        After a timeout, the state of the connection is unknown. The caller must retire it, as for other SMB timeouts.
        """
        tree, native_path = self._child_file(name)
        length = _small_read_length(expected_size, maximum)
        while True:
            self._check()
            content = _read_file_compound(
                tree, native_path, expected_id, length, io=self._handles[-1]._io, timeout=timeout
            ) or self._read_file_sequential(name, expected_id, maximum=maximum, timeout=timeout, **session)
            if content.size > maximum:
                raise SmbFileTooLargeError("The file is too large to read here. Open it in a viewer.")
            if content.size <= length or len(content.data) >= content.size:
                return content
            # The file is larger than in the directory listing. `length` grows in each pass, so the loop ends at the maximum.
            length = _small_read_length(content.size, maximum)

    def _read_file_sequential(
        self, name: str, expected_id: bytes | None, *, maximum: int, timeout: float, **session: Any
    ) -> SmbFileContent:
        """Read with separate requests if the connection cannot send the compound now."""
        raw = self.open_search_file(name, expected_id, timeout=timeout, **session)
        try:
            with SMBFileTransaction(raw) as transaction:
                query_info(transaction, FileAllInformation, output_buffer_length=DIRECTORY_READ_BUFFER_BYTES)
            (information,) = transaction.results
            size = information["standard_information"]["end_of_file"].get_value()
            data = bytearray()
            while len(data) < min(size, maximum):
                self._check()
                chunk = raw.read(min(size - len(data), SMALL_READ_CHUNK_BYTES))
                if not chunk:
                    break
                data += chunk
            return _file_content(bytes(data), information)
        finally:
            raw.close()

    def open_search_file(self, name: str, expected_id: bytes | None, *, timeout: float, **session: Any) -> SMBFileIO:
        """Open a regular file without following redirects while its parent stays pinned."""
        tree, native_path = self._child_file(name)
        self.verify()
        path = str(PureWindowsPath(tree.share_name).joinpath(*native_path.split("\\")))
        raw = SMBFileIO(path, mode="rb", share_access="rwd", **session)
        try:
            if raw.fd.tree_connect is not tree or raw.fd.file_name != native_path:
                raise DirectoryTraversalError(SOURCE_BINDING_ERROR)
            raw.fd.connection = _NoFollowConnection(raw.fd.connection, time.monotonic() + timeout)
            raw.fd.create(
                ImpersonationLevel.Impersonation,
                FilePipePrinterAccessMask.FILE_READ_DATA | FilePipePrinterAccessMask.FILE_READ_ATTRIBUTES,
                FileAttributes.FILE_ATTRIBUTE_NORMAL,
                ShareAccess.FILE_SHARE_READ | ShareAccess.FILE_SHARE_WRITE | ShareAccess.FILE_SHARE_DELETE,
                CreateDisposition.FILE_OPEN,
                CreateOptions.FILE_NON_DIRECTORY_FILE | CreateOptions.FILE_OPEN_REPARSE_POINT,
            )
            if raw.fd.file_attributes & (FileAttributes.FILE_ATTRIBUTE_REPARSE_POINT | FileAttributes.FILE_ATTRIBUTE_DIRECTORY):
                raise DirectoryTraversalError(SOURCE_BINDING_ERROR)
            if expected_id is not None:
                with SMBFileTransaction(raw) as transaction:
                    query_info(transaction, FileInternalInformation)
                (information,) = transaction.results
                actual_id = information["index_number"].get_value()
                if type(actual_id) is not int or actual_id.to_bytes(8, "little") != expected_id:
                    raise DirectoryTraversalError("The archive changed during search. Start a new search and try again.")
            self.verify()
            raw.fd.connection = _NoFollowConnection(tree.session.connection)
            return raw
        except BaseException:
            raw.fd.connection = _NoFollowConnection(tree.session.connection)
            try:
                raw.close()
            except Exception as error:
                logger.warning("Search file cleanup failed (%s).", type(error).__name__)
            raise

    def has_directory_child(self, name: str) -> bool:
        if self._safe_child_lookup is not None:
            return self._safe_child_lookup(name)
        _component(name)
        parent = self._identities[-1].native_name.replace("\\", "/").lstrip("/")
        _validate_traversal_path(f"{parent}/{name}" if parent else name)
        self.verify()
        records = self._handles[-1].records(self._check, pattern=name)
        try:
            for record in records:
                if record.name != name:
                    continue
                attributes = record.smb_info.file_attributes
                if attributes & FileAttributes.FILE_ATTRIBUTE_REPARSE_POINT:
                    raise DirectoryTraversalError(SOURCE_BINDING_ERROR)
                self.verify()
                return bool(attributes & FileAttributes.FILE_ATTRIBUTE_DIRECTORY)
        finally:
            records.close()
        self.verify()
        return False

    def levels_to_parent_with_directory(self, name: str, levels: int) -> int | None:
        """Look for a directory in this one and in the pinned parents. Return the number of levels up, or None.

        `levels` is the number of parents that belong to the source. A redirected directory does not count.
        """
        _component(name)
        if levels >= len(self._handles):
            raise DirectoryTraversalError(SOURCE_BINDING_ERROR)
        for level in range(levels + 1):
            records = self._handles[-1 - level].records(self._check, pattern=name)
            try:
                for record in records:
                    attributes = record.smb_info.file_attributes
                    if (
                        record.name == name
                        and attributes & FileAttributes.FILE_ATTRIBUTE_DIRECTORY
                        and not attributes & FileAttributes.FILE_ATTRIBUTE_REPARSE_POINT
                    ):
                        self.verify()
                        return level
            finally:
                records.close()
        self.verify()
        return None

    def close(self) -> None:
        self._records.close()
        handles, self._handles = self._handles, []
        _close_handles(handles[self._retained :])


def _close_handles(handles: list[SmbDirectoryHandle]) -> None:
    failure: Exception | None = None
    for handle in reversed(handles):
        try:
            handle.close()
        except Exception as error:
            if failure is None:
                failure = error
            else:
                logger.warning("Directory handle cleanup failed (%s).", type(error).__name__)
    if failure is not None:
        raise failure


class _NoFollowConnection:
    """Keep smbprotocol response callbacks from replaying a redirected CREATE."""

    def __init__(self, connection: Any, deadline: float | None = None) -> None:
        self._connection = connection
        self._deadline = deadline

    def __getattr__(self, name: str) -> Any:
        return getattr(self._connection, name)

    def receive(self, request: Any, wait: bool = True, timeout: float | None = None, resolve_symlinks: bool = False) -> Any:
        if resolve_symlinks:
            raise DirectoryTraversalError(SOURCE_BINDING_ERROR)
        if self._deadline is not None:
            remaining = self._deadline - time.monotonic()
            if remaining <= 0:
                raise DirectoryPipelineTimeout("Directory pipeline response timed out. Retry verification after the connection recovers.")
            timeout = min(timeout, remaining) if timeout is not None else remaining
        options: dict[str, Any] = {"resolve_symlinks": False}
        if not wait:
            options["wait"] = False
        if timeout is not None:
            options["timeout"] = timeout
        try:
            return self._connection.receive(request, **options)
        except SMBException as error:
            if self._deadline is not None and time.monotonic() >= self._deadline:
                raise DirectoryPipelineTimeout("Directory pipeline response timed out. Retry after the connection recovers.") from error
            raise


def _small_read_length(size: int | None, maximum: int) -> int:
    """Fill the last credit, because the server charges for it anyway. The file can grow a little after the listing."""
    expected = min(max(size or 1, 1), maximum)
    return min((expected + SMB_CREDIT_BYTES - 1) // SMB_CREDIT_BYTES * SMB_CREDIT_BYTES, max(maximum, 1))


def _file_content(data: bytes, information: Any) -> SmbFileContent:
    basic = information["basic_information"]
    return SmbFileContent(
        data,
        information["standard_information"]["end_of_file"].get_value(),
        _filetime(basic["creation_time"].get_value()),
        _filetime(basic["last_write_time"].get_value()),
    )


def _check_opened_file(information: Any, native_path: str, expected_id: bytes | None) -> None:
    """The handle must be the regular file at the expected path. A redirect or a replaced file fails here."""
    attributes = information["basic_information"]["file_attributes"].get_value()
    index_number = information["internal_information"]["index_number"].get_value()
    if (
        attributes & (FileAttributes.FILE_ATTRIBUTE_REPARSE_POINT | FileAttributes.FILE_ATTRIBUTE_DIRECTORY)
        or information["standard_information"]["directory"].get_value()
        or information["name_information"]["file_name"].get_value() != "\\" + native_path
    ):
        raise DirectoryTraversalError(SOURCE_BINDING_ERROR)
    if expected_id is not None and index_number.to_bytes(8, "little") != expected_id:
        raise DirectoryTraversalError("The file changed after the directory listing. Refresh the listing and try again.")


def _read_file_compound(
    tree: Any, native_path: str, expected_id: bytes | None, length: int, *, io: SmbDirectoryIo, timeout: float
) -> SmbFileContent | None:
    """Open, check, read, and close a file in one related compound. Return None if the connection cannot send it now."""
    connection = tree.session.connection
    send_scan_compound = getattr(connection, "send_scan_compound", None)
    if not callable(send_scan_compound) or length > connection.max_read_size:
        return None
    descriptor = Open(tree, native_path)
    descriptor.connection = _NoFollowConnection(connection, time.monotonic() + timeout)
    query = SMB2QueryInfoRequest()
    query["info_type"] = FileAllInformation.INFO_TYPE
    query["file_info_class"] = FileAllInformation.INFO_CLASS
    query["file_id"] = descriptor.file_id
    query["output_buffer_length"] = DIRECTORY_READ_BUFFER_BYTES

    def receive_information(request: Any) -> Any:
        parsed = SMB2QueryInfoResponse()
        parsed.unpack(descriptor.connection.receive(request)["data"].get_value())
        return parsed.parse_buffer(FileAllInformation)

    def receive_data(request: Any) -> bytes:
        try:
            response = SMB2ReadResponse()
            response.unpack(descriptor.connection.receive(request)["data"].get_value())
        except EndOfFile:
            return b""
        return bytes(response["buffer"].get_value())

    read, _receive = descriptor.read(0, length, send=False)
    actions = [
        descriptor.create(
            ImpersonationLevel.Impersonation,
            FilePipePrinterAccessMask.FILE_READ_DATA | FilePipePrinterAccessMask.FILE_READ_ATTRIBUTES,
            FileAttributes.FILE_ATTRIBUTE_NORMAL,
            ShareAccess.FILE_SHARE_READ | ShareAccess.FILE_SHARE_WRITE | ShareAccess.FILE_SHARE_DELETE,
            CreateDisposition.FILE_OPEN,
            CreateOptions.FILE_NON_DIRECTORY_FILE | CreateOptions.FILE_OPEN_REPARSE_POINT,
            send=False,
        ),
        (query, receive_information),
        (read, receive_data),
        descriptor.close(send=False),
    ]
    messages = [message for message, _receive in actions]
    try:
        requests = send_scan_compound(
            messages,
            session_id=tree.session.session_id,
            tree_id=tree.tree_connect_id,
            reserve=SCAN_CREDIT_RESERVE,
            credit_target=SCAN_CREDIT_RESERVE + SMALL_READ_CREDIT_TARGET,
        )
    except Exception as error:
        io.record_request()
        raise DirectoryPipelineTransportError("The file request was not sent. Reconnect the source and try again.") from error
    if requests is None:
        return None
    io.record_request()

    results: list[Any] = []
    failure: BaseException | None = None
    # Receive each response, also after a failure. Otherwise, the connection keeps the open requests.
    for (_message, receive), request in zip(actions, requests, strict=True):
        try:
            results.append(receive(request))
        except (StructError, ValueError):
            failure = failure or DirectoryTraversalError("The file response is invalid. Reconnect the source and try again.")
        except BaseException as error:
            if failure is None or isinstance(error, TimeoutError):
                failure = error
    if descriptor.connected and not isinstance(failure, TimeoutError):
        _close_after_compound(descriptor, tree, io)
    if failure is not None:
        raise failure
    _created, information, data, _closed = results
    _check_opened_file(information, native_path, expected_id)
    return _file_content(data, information)


def _close_after_compound(descriptor: Any, tree: Any, io: SmbDirectoryIo) -> None:
    """Close a handle that the compound opened but did not close."""
    try:
        close_message, receive_close = descriptor.close(send=False)
        io.record_request()
        receive_close(tree.session.connection.send(close_message, tree.session.session_id, tree.tree_connect_id))
    except Exception as error:
        logger.warning("Compound cleanup failed (%s).", type(error).__name__)


class SmbCompoundDirectoryReader(SmbDirectoryRead):
    """Read and close a known directory in one related compound, or request fallback."""

    def __init__(
        self,
        tree: Any,
        native_path: str,
        expected_id: bytes,
        check: Callable[[], None],
        *,
        safe_child_lookup: Callable[[str], bool] | None = None,
        deferred: bool = False,
        credit_reserve: int = 0,
        timeout: float | None = None,
        fallback: Callable[[], SmbDirectoryRead] | None = None,
        io: SmbDirectoryIo | None = None,
        include_files: bool = False,
        check_path: bool = False,
    ) -> None:
        self._check = check
        self._io = io if io is not None else SmbDirectoryIo()
        self._handles = []
        self._identities = []
        self._retained = 0
        self._safe_child_lookup = safe_child_lookup
        self._include_files = include_files
        self._closed = False
        self.complete = False
        self._pending: tuple[Any, list[Any], list[Any], Any, str, bytes] | None = None
        self._fallback = fallback
        self.connection = tree.session.connection
        self._tree = tree
        self.sent = False
        self._records = self._checked_records(())
        if len(expected_id) != 8 or int.from_bytes(expected_id, "little") in SMB_UNAVAILABLE_FILE_IDS:
            raise DirectoryTraversalError(SOURCE_BINDING_ERROR)
        check()
        connection = tree.session.connection
        maximum = min(connection.max_transact_size, SCAN_QUERY_BUFFER_MAX_BYTES)
        if not connection.supports_multi_credit:
            maximum = min(maximum, SMB_CREDIT_BYTES)
        with connection.sequence_lock:
            available = connection.sequence_window["high"] - connection.sequence_window["low"]
        full_charge = COMPOUND_FIXED_CREDITS + COMPOUND_DIRECTORY_QUERIES * ((maximum + SMB_CREDIT_BYTES - 1) // SMB_CREDIT_BYTES)
        self.credit_target = SCAN_PIPELINE_DEPTH * full_charge + credit_reserve
        query_credits = (available - credit_reserve - COMPOUND_FIXED_CREDITS) // COMPOUND_DIRECTORY_QUERIES
        maximum = min(maximum, query_credits * SMB_CREDIT_BYTES)
        if maximum < 1:
            return
        descriptor = Open(tree, native_path)
        descriptor.connection = _NoFollowConnection(connection, None if timeout is None else time.monotonic() + timeout)
        create = descriptor.create(
            ImpersonationLevel.Impersonation,
            DirectoryAccessMask.FILE_LIST_DIRECTORY | DirectoryAccessMask.FILE_READ_ATTRIBUTES,
            FileAttributes.FILE_ATTRIBUTE_DIRECTORY,
            ShareAccess.FILE_SHARE_READ | ShareAccess.FILE_SHARE_WRITE | ShareAccess.FILE_SHARE_DELETE,
            CreateDisposition.FILE_OPEN,
            CreateOptions.FILE_DIRECTORY_FILE | CreateOptions.FILE_OPEN_REPARSE_POINT,
            send=False,
        )
        information_type = FileAllInformation if check_path else FileInternalInformation
        query = SMB2QueryInfoRequest()
        query["info_type"] = information_type.INFO_TYPE
        query["file_info_class"] = information_type.INFO_CLASS
        query["file_id"] = descriptor.file_id
        query["output_buffer_length"] = DIRECTORY_READ_BUFFER_BYTES if check_path else len(FileInternalInformation())

        def receive_identity(request: Any) -> Any:
            response = descriptor.connection.receive(request)
            parsed = SMB2QueryInfoResponse()
            parsed.unpack(response["data"].get_value())
            information = parsed.parse_buffer(information_type)
            if not check_path:
                return information
            if information["name_information"]["file_name"].get_value() != "\\" + native_path:
                raise DirectoryTraversalError(SOURCE_BINDING_ERROR)
            return information["internal_information"]

        def receive_directory(request: Any) -> SmbDirectoryBatch:
            if include_files:
                return _receive_directory(descriptor.connection, request, include_files=True)
            return _receive_directory(descriptor.connection, request)

        actions = [
            create,
            (query, receive_identity),
            descriptor.query_directory(
                "*",
                FileInformationClass.FILE_ID_FULL_DIRECTORY_INFORMATION,
                flags=QueryDirectoryFlags.SMB2_RESTART_SCANS,
                max_output=maximum,
                send=False,
            ),
            descriptor.query_directory(
                "*",
                FileInformationClass.FILE_ID_FULL_DIRECTORY_INFORMATION,
                flags=0,
                max_output=maximum,
                send=False,
            ),
            descriptor.close(send=False),
        ]
        check()
        actions = [(message, receive_directory if position in (2, 3) else receive) for position, (message, receive) in enumerate(actions)]
        messages = [message for message, _receive in actions]
        if credit_reserve:
            send_scan_compound = getattr(connection, "send_scan_compound", None)
            if not callable(send_scan_compound):
                return
            try:
                requests = send_scan_compound(
                    messages,
                    session_id=tree.session.session_id,
                    tree_id=tree.tree_connect_id,
                    reserve=credit_reserve,
                    credit_target=self.credit_target,
                )
            except Exception as error:
                self._io.record_request()
                raise DirectoryPipelineTransportError(
                    "Directory compound send failed. Reconnect the source and retry verification."
                ) from error
            if requests is None:
                return
            self._io.record_request()
        else:
            self._io.record_request()
            requests = connection.send_compound(messages, tree.session.session_id, tree.tree_connect_id, related=True)
        self.sent = True
        self._pending = (descriptor, actions, requests, tree, native_path, expected_id)
        if not deferred:
            self.finish()

    def grow_credits(self, timeout: float) -> None:
        """Use one bounded echo when no compound can fit and none is in flight."""
        with self.connection.sequence_lock:
            available = self.connection.sequence_window["high"] - self.connection.sequence_window["low"]
        if available > 0:
            self._io.record_request()
            self.connection.echo(sid=self._tree.session.session_id, timeout=timeout, credit_request=self.credit_target)

    def result(self) -> SmbDirectoryRead:
        self.finish()
        if self.complete:
            return self
        if self._fallback is None:
            raise DirectoryTraversalError("Directory read needs loop traversal. Retry source verification.")
        self.close()
        return self._fallback()

    def finish(self) -> None:
        """Drain this parent's responses exactly once before publishing its listing."""
        pending, self._pending = self._pending, None
        if pending is None:
            return
        descriptor, actions, requests, tree, native_path, expected_id = pending
        connection = tree.session.connection
        results: list[Any] = []
        exhausted: set[int] = set()
        failure: BaseException | None = None
        closed = False
        attributes = None
        for position, ((_message, receive), request) in enumerate(zip(actions, requests, strict=True)):
            result = None
            try:
                result = receive(request)
                if position == 0:
                    attributes = descriptor.file_attributes
                    if (
                        type(attributes) is not int
                        or not attributes & FileAttributes.FILE_ATTRIBUTE_DIRECTORY
                        or attributes & FileAttributes.FILE_ATTRIBUTE_REPARSE_POINT
                    ) and failure is None:
                        failure = DirectoryTraversalError(SOURCE_BINDING_ERROR)
                if position == 1:
                    actual_id = result["index_number"].get_value()
                    if (type(actual_id) is not int or actual_id != int.from_bytes(expected_id, "little")) and failure is None:
                        failure = DirectoryTraversalError("Directory FileId changed. Retry verification of its parent.")
                if position == len(actions) - 1:
                    closed = True
            except (NoMoreFiles, NoSuchFile) as error:
                if position in (2, 3):
                    exhausted.add(position)
                elif failure is None:
                    failure = error
            except (StructError, ValueError):
                if failure is None:
                    failure = DirectoryTraversalError(
                        "Directory enumeration returned invalid response data. Reconnect the source and retry verification."
                    )
            except BaseException as error:
                if failure is None or isinstance(error, TimeoutError):
                    failure = error
            results.append(result)
        if not closed and attributes is not None:
            try:
                close_message, receive_close = descriptor.close(send=False)
                self._io.record_request()
                receive_close(connection.send(close_message, tree.session.session_id, tree.tree_connect_id))
            except TimeoutError as error:
                failure = error
            except Exception as error:
                logger.warning("Directory compound cleanup failed (%s).", type(error).__name__)
        if failure is not None:
            raise failure
        self._check()
        actual_id = int.from_bytes(expected_id, "little")
        self._identities = [
            SmbDirectoryIdentity(
                connection.server_guid,
                tree.session.session_id,
                tree.tree_connect_id,
                None,
                None,
                actual_id,
                "\\" + native_path,
            )
        ]
        if not exhausted:
            if not results[2] or not results[3]:
                raise DirectoryTraversalError("Directory enumeration made no progress. Retry source verification.")
            return
        if 2 in exhausted and results[3]:
            raise DirectoryTraversalError("Directory enumeration changed after completion. Retry source verification.")
        if 2 not in exhausted and not results[2]:
            raise DirectoryTraversalError("Directory enumeration made no progress. Retry source verification.")
        self.complete = True
        self._records = self._checked_records(results[2] or ())

    def _checked_records(self, records: Any) -> Generator[Any, None, None]:
        for record in records:
            self.verify()
            yield record

    def __next__(self) -> SmbDirectoryEntry:
        self.finish()
        self.verify()
        return super().__next__()

    def verify(self) -> None:
        self._check()
        if self._closed or not self.complete:
            raise DirectoryTraversalError(SOURCE_BINDING_ERROR)

    def has_directory_child(self, name: str) -> bool:
        self.verify()
        if self._safe_child_lookup is None:
            raise DirectoryTraversalError("Directory child validation needs the bound root. Retry source verification.")
        return self._safe_child_lookup(name)

    def close(self) -> None:
        try:
            self.finish()
        finally:
            self._closed = True
            super().close()


class SmbDirectoryRoot:
    """Own no-delete root handles until source workers and shutdown finish."""

    def __init__(self, path: str) -> None:
        self._path = PureWindowsPath(path)
        self.io = SmbDirectoryIo()
        if not self._path.is_absolute() or not self._path.drive.startswith("\\\\") or self._path.drive.startswith(("\\\\?", "\\\\.")):
            raise DirectoryTraversalError(SOURCE_BINDING_ERROR)
        self._prefix = self._path.parts[1:]
        _validate_traversal_path("/".join(self._prefix))
        for component in self._prefix:
            _component(component)
        self._binding: tuple[SmbDirectoryIdentity, ...] | None = None
        self._capabilities: dict[str, bool] = {}
        self._volume_cache: dict[int, _SmbVolumeInformation] = {}
        self._held_handles: list[SmbDirectoryHandle] = []
        self._verification_version = 0
        self._verified_version = 0
        self._closed = False
        self._lock = RLock()

    def close(self) -> None:
        with self._lock:
            self._closed = True
            handles, self._held_handles = self._held_handles, []
        _close_handles(handles)

    def replacement(self) -> "SmbDirectoryRoot":
        """Bind fresh handles after a connection or root-binding change."""
        replacement = SmbDirectoryRoot(str(self._path))
        replacement.io = self.io
        self.close()
        return replacement

    def require_verification(self) -> None:
        """Require a full root probe after a source read fails."""
        with self._lock:
            self._verification_version += 1

    def read(
        self, parent: str, check: Callable[[], None], *, full_root_check: bool = True, include_files: bool = False, **session: Any
    ) -> SmbDirectoryRead:
        _validate_traversal_path(parent)
        _validate_traversal_path("/".join((*self._prefix, parent)) if parent else "/".join(self._prefix))
        if parent:
            validate_directory_path(parent)
        components = (*self._prefix, *(parent.split("/") if parent else ()))
        handles: list[SmbDirectoryHandle] = []
        identities: list[SmbDirectoryIdentity] = []
        retained = 0
        read_check = check

        def check_binding() -> None:
            self._observed_binding(check)

        try:
            with self._lock:
                check()
                if self._closed:
                    raise DirectoryBindingChangedError(SOURCE_BINDING_ERROR)
                verification_version = self._verification_version
                full_root_check = full_root_check or verification_version != self._verified_version
                if not full_root_check and self._binding is not None:
                    check_binding()
                    handles.extend(self._held_handles)
                    identities.extend(self._binding)
                    retained = len(handles)
                    read_check = check_binding
                    components = tuple(parent.split("/")) if parent else ()
                else:
                    for held, expected in zip(self._held_handles, self._binding or (), strict=True):
                        try:
                            if not held.identity(check).same_binding(expected):
                                raise DirectoryBindingChangedError(SOURCE_BINDING_ERROR)
                        except (OSError, SMBException, ValueError) as error:
                            if isinstance(error, InterruptedError):
                                raise
                            raise DirectoryBindingChangedError(SOURCE_BINDING_ERROR) from error
            path = self._path if retained else PureWindowsPath(self._path.anchor)
            for position in range(1 if retained else 0, len(components) + 1):
                read_check()
                if position:
                    component = components[position - 1]
                    _component(component)
                    path /= component
                try:
                    handle = SmbDirectoryHandle(
                        str(path),
                        read_check,
                        capabilities=self._capabilities,
                        volume_cache=self._volume_cache,
                        io=self.io,
                        **session,
                    )
                    handles.append(handle)
                    if retained and handle.fd.connection is not self._held_handles[-1].fd.connection:
                        raise DirectoryBindingChangedError(SOURCE_BINDING_ERROR)
                    identity = handle.identity(read_check)
                except (OSError, SMBException, ValueError) as error:
                    if not retained and position <= len(self._prefix) and not isinstance(error, InterruptedError):
                        raise DirectoryBindingChangedError(SOURCE_BINDING_ERROR) from error
                    raise
                if identities and (
                    identity.session_id != identities[-1].session_id
                    or identity.tree_id != identities[-1].tree_id
                    or identity.native_name != identities[-1].native_name.rstrip("\\") + "\\" + components[position - 1]
                ):
                    raise DirectoryTraversalError(SOURCE_BINDING_ERROR)
                identities.append(identity)
            binding = tuple(identities[: len(self._prefix) + 1])
            with self._lock:
                read_check()
                if self._closed:
                    raise DirectoryBindingChangedError(SOURCE_BINDING_ERROR)
                if full_root_check:
                    self._verified_version = verification_version
                if self._binding is None:
                    self._binding = binding
                    self._held_handles = handles[: len(binding)]
                    return SmbDirectoryRead(handles, identities, check, retained=len(binding), include_files=include_files)
                elif not all(current.same_binding(expected) for current, expected in zip(binding, self._binding, strict=True)):
                    raise DirectoryBindingChangedError(SOURCE_BINDING_ERROR)
            return SmbDirectoryRead(
                handles,
                identities,
                read_check,
                retained=retained,
                local_verify=check_binding if retained and not parent else None,
                include_files=include_files,
            )
        except BaseException:
            self.require_verification()
            try:
                _close_handles(handles[retained:])
            except Exception as error:
                logger.warning("Directory handle cleanup failed (%s).", type(error).__name__)
            raise

    def read_listed(
        self, path: str, expected_id: bytes, check: Callable[[], None], *, timeout: float, **session: Any
    ) -> SmbDirectoryRead | None:
        """List a directory with its files in one request. Return None if this needs `read`.

        `expected_id` must come from the verified listing of the parent directory. The server returns the ID and the
        path of the opened handle. Thus, a directory that somebody replaced or redirected after the listing fails,
        and it is not necessary to open all parent directories again.
        """
        _validate_traversal_path("/".join((*self._prefix, path)))
        for component in path.split("/"):
            _component(component)
        if int.from_bytes(expected_id, "little") in SMB_UNAVAILABLE_FILE_IDS:
            return None

        def observed_check() -> None:
            self._observed_binding(check)

        tree, native_path = _directory_tree(str(self._path.joinpath(*path.split("/"))), **session)
        with self._lock:
            root = self._observed_binding(check)
            if (
                tree.session.session_id != root.session_id
                or tree.tree_connect_id != root.tree_id
                or tree.session.connection is not self._held_handles[-1].fd.tree_connect.session.connection
            ):
                raise DirectoryBindingChangedError(SOURCE_BINDING_ERROR)
        reader = SmbCompoundDirectoryReader(
            tree,
            native_path,
            expected_id,
            observed_check,
            credit_reserve=SCAN_CREDIT_RESERVE,
            timeout=timeout,
            io=self.io,
            include_files=True,
            check_path=True,
        )
        if reader.complete:
            return reader
        reader.close()
        return None

    def _observed_binding(self, check: Callable[[], None]) -> SmbDirectoryIdentity:
        with self._lock:
            check()
            if self._closed or self._binding is None or not self._held_handles:
                raise DirectoryBindingChangedError(SOURCE_BINDING_ERROR)
            for held, expected in zip(self._held_handles, self._binding, strict=True):
                tree = held.fd.tree_connect
                if (
                    held.closed
                    or tree.is_dfs_share is not False
                    or held.fd.connection is not tree.session.connection
                    or held.fd.connection.server_guid != expected.server_guid
                    or tree.session.session_id != expected.session_id
                    or tree.tree_connect_id != expected.tree_id
                ):
                    raise DirectoryBindingChangedError(SOURCE_BINDING_ERROR)
            return self._binding[-1]

    def read_observed(
        self,
        parent: str,
        expected_id: bytes,
        check: Callable[[], None],
        *,
        deferred: bool = False,
        credit_reserve: int = 0,
        timeout: float | None = None,
        include_files: bool = False,
        **session: Any,
    ) -> SmbDirectoryRead:
        """Read one known parent while observation protects ancestor changes."""
        validate_directory_path(parent)
        _validate_traversal_path("/".join((*self._prefix, parent)))
        for component in parent.split("/"):
            _component(component)
        root_identity = self._observed_binding(check)

        def observed_check() -> None:
            self._observed_binding(check)

        def safe_child_lookup(name: str) -> bool:
            read = self.read(parent, observed_check, full_root_check=False, **session)
            try:
                return read.has_directory_child(name)
            finally:
                read.close()

        with self._lock:
            needs_verification = self._verification_version != self._verified_version
        if needs_verification:
            self.read("", check, **session).close()
        tree, native_path = _directory_tree(str(self._path.joinpath(*parent.split("/"))), **session)
        with self._lock:
            self._observed_binding(check)
            if (
                tree.session.session_id != root_identity.session_id
                or tree.tree_connect_id != root_identity.tree_id
                or tree.session.connection is not self._held_handles[-1].fd.tree_connect.session.connection
            ):
                raise DirectoryBindingChangedError(SOURCE_BINDING_ERROR)
        compound = SmbCompoundDirectoryReader(
            tree,
            native_path,
            expected_id,
            observed_check,
            safe_child_lookup=safe_child_lookup,
            deferred=deferred,
            credit_reserve=credit_reserve,
            timeout=timeout,
            fallback=lambda: self._read_observed_loop(
                parent, expected_id, observed_check, safe_child_lookup, include_files=include_files, **session
            ),
            io=self.io,
            include_files=include_files,
        )
        return compound if deferred else compound.result()

    def _read_observed_loop(
        self,
        parent: str,
        expected_id: bytes,
        observed_check: Callable[[], None],
        safe_child_lookup: Callable[[str], bool],
        *,
        include_files: bool = False,
        **session: Any,
    ) -> SmbDirectoryRead:
        root_identity = self._observed_binding(observed_check)
        handle = SmbDirectoryHandle(
            str(self._path.joinpath(*parent.split("/"))),
            observed_check,
            capabilities=self._capabilities,
            volume_cache=self._volume_cache,
            io=self.io,
            **session,
        )
        try:
            identity = handle.identity(observed_check)
            if (
                identity.session_id != root_identity.session_id
                or identity.tree_id != root_identity.tree_id
                or identity.native_name != root_identity.native_name.rstrip("\\") + "\\" + parent.replace("/", "\\")
                or identity.file_id in SMB_UNAVAILABLE_FILE_IDS
                or identity.file_id.to_bytes(8, "little") != expected_id
            ):
                raise DirectoryTraversalError(SOURCE_BINDING_ERROR)

            return SmbDirectoryRead([handle], [identity], observed_check, safe_child_lookup=safe_child_lookup, include_files=include_files)
        except BaseException:
            try:
                handle.close()
            except Exception as error:
                logger.warning("Directory handle cleanup failed (%s).", type(error).__name__)
            raise
