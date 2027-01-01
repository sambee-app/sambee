"""List and read notes through the safe SMB reader, with the fixtures that the Companion uses too."""

import asyncio
import json
import threading
import time
import zlib
from contextlib import nullcontext
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import pytest
from pydantic import ValidationError

from app.api._source_stream import GZIP_WINDOW_BITS, gzip_stream
from app.core.note_scan_contract import LIMITS, NoteListRequest, NoteReadRequest
from app.services import note_scan
from app.services.directory_traversal import SmbDirectoryRoot
from app.services.note_scan import NoteListWorker, NoteReadWorker, stream_note_scan
from app.services.note_scan_admission import NoteScanAdmission
from app.storage.smb import SMBBackend
from tests.test_directory_index_contract import smb_directory_server  # noqa: F401

FIXTURES = json.loads((Path(__file__).parents[2] / "shared" / "note-scan" / "fixtures.json").read_text(encoding="utf-8"))
SOURCE = r"\\host\share\base"
DIRECTORY = 16
FREE_PLACE_TIMEOUT_SECONDS = 5


async def _allowed():
    return True


@pytest.fixture
def note_server(smb_directory_server, monkeypatch):  # noqa: F811
    server = smb_directory_server
    server.record_ids = True
    server.connection.sequence_window["high"] = 128
    server.directories.clear()
    server.directories[""] = [("base", DIRECTORY)]
    server.directories["base"] = []
    for path, text in FIXTURES["tree"].items():
        parent = "base"
        *folders, name = path.split("/")
        for folder in folders:
            child = f"{parent}\\{folder}"
            if child not in server.directories:
                server.directories[child] = []
                server.directories[parent].append((folder, DIRECTORY))
            parent = child
        server.directories[parent].append((name, 0))
        server.files[f"{parent}\\{name}"] = text.encode()
    # The fake server answers one request at a time.
    monkeypatch.setattr(note_scan, "READ_WORKERS", 1)
    return server


def _backend():
    backend = Mock(spec=SMBBackend)
    backend.directory_search_context.side_effect = lambda: nullcontext((SOURCE, {}))
    backend._invalidate_pooled_connection = AsyncMock()
    return backend


def _scan(worker, request, *, authorize=_allowed, backend=None):
    async def collect():
        backend_mock = backend or _backend()
        stream = stream_note_scan(lambda release: worker(request, backend_mock, authorize, release), "key")
        return [json.loads(line) async for line in stream]

    return asyncio.run(collect())


def _list(path="Team/Vault/Start.md", **options):
    return _scan(NoteListWorker, NoteListRequest(version=1, path=path, require_vault=True), **options)


def _read(*paths, **options):
    records = _scan(NoteReadWorker, NoteReadRequest(version=1, paths=list(paths)), **options)
    return {record["path"]: record for record in records[:-1]}, records[-1]


def _paths(records):
    return sorted(file["path"] for record in records if record["type"] == "files" for file in record["files"])


@pytest.mark.parametrize("case", FIXTURES["lists"], ids=lambda case: case["name"])
def test_list_fixtures(note_server, case):
    records = _scan(NoteListWorker, NoteListRequest(**case["request"]))
    scopes = [{"path": record["path"], "vault": record["vault"]} for record in records if record["type"] == "scope"]
    assert scopes == ([case["scope"]] if case["scope"] else [])
    assert _paths(records) == sorted(case["files"])
    assert (records[-1]["type"], records[-1]["reason"]) == ("end", case["reason"])


def test_read_fixtures(note_server):
    notes, end = _read(*FIXTURES["read"]["request"]["paths"])
    assert end["reason"] == "complete"
    assert {path: {key: note[key] for key in ("text", "error") if key in note} for path, note in notes.items()} == FIXTURES["read"]["notes"]
    assert notes["Team/Vault/Start.md"]["size"] == len("# Start")


@pytest.mark.parametrize("path", FIXTURES["invalid_list_paths"])
def test_list_refuses_paths_outside_the_source(path):
    with pytest.raises(ValidationError):
        NoteListRequest(version=1, path=path, require_vault=True)


@pytest.mark.parametrize("path", FIXTURES["invalid_read_paths"])
def test_read_refuses_other_files_and_unsafe_paths(path):
    with pytest.raises(ValidationError):
        NoteReadRequest(version=1, paths=[path])


def test_list_names_folders_without_access_and_is_complete(note_server):
    note_server.denied.add("base\\Team\\Vault\\Notes")
    records = _list()
    assert "Team/Vault/Start.md" in _paths(records)
    assert not any(path.startswith("Team/Vault/Notes/") for path in _paths(records))
    assert records[-1] | {"path": None} == {
        "type": "end",
        "reason": "complete",
        "path": None,
        "denied_folders": ["Team/Vault/Notes"],
        "denied_folder_count": 1,
        "failed_folders": [],
        "failed_folder_count": 0,
        "unsafe_name_count": 0,
    }


def test_list_is_not_complete_if_a_folder_changed(note_server):
    folder = "base\\Team\\Vault\\Notes"
    note_server.names[folder] = "\\private\\Notes"
    end = _list()[-1]
    assert (end["reason"], end["failed_folders"]) == ("partial", ["Team/Vault/Notes"])


def test_list_names_the_parent_folder_that_denies_access(note_server):
    note_server.metadata_denied.add("base\\Team")
    end = _list()[-1]
    assert (end["reason"], end["path"]) == ("access_denied", "Team")


@pytest.mark.parametrize(("limit", "value", "reason"), [("entries", 3, "entry_limit"), ("notes", 2, "note_limit")])
def test_list_stops_at_a_limit(note_server, monkeypatch, limit, value, reason):
    monkeypatch.setitem(LIMITS, limit, value)
    assert _list()[-1]["reason"] == reason


def test_list_sends_files_in_groups(note_server, monkeypatch):
    monkeypatch.setitem(LIMITS, "list_batch_files", 4)
    assert [len(record["files"]) for record in _list() if record["type"] == "files"] == [4, 2]


def test_read_reports_large_and_binary_notes_without_stopping(note_server, monkeypatch):
    monkeypatch.setitem(LIMITS, "note_bytes", 10)
    note_server.files["base\\Team\\Vault\\Start.md"] = b"x" * 11
    note_server.files["base\\Team\\Vault\\UPPER.MD"] = b"\xff\xfe"
    notes, end = _read("Team/Vault/Start.md", "Team/Vault/UPPER.MD", "Team/Vault/empty.md")
    assert end["reason"] == "complete"
    assert notes["Team/Vault/Start.md"]["error"] == "too_large"
    assert notes["Team/Vault/UPPER.MD"]["error"] == "not_utf8"
    assert notes["Team/Vault/empty.md"]["text"] == ""


def test_read_does_not_follow_a_redirected_note(note_server):
    note_server.names["base\\Team\\Vault\\Start.md"] = "\\private\\Start.md"
    notes, _end = _read("Team/Vault/Start.md")
    assert notes["Team/Vault/Start.md"] == {"type": "note_error", "path": "Team/Vault/Start.md", "error": "unreadable"}


def test_read_retires_the_connection_after_a_timeout(note_server):
    note_server.stall_path = "base\\Team\\Vault\\Start.md"
    backend = _backend()
    _notes, end = _read("Team/Vault/Start.md", backend=backend)
    assert end["reason"] == "source_failure"
    backend._invalidate_pooled_connection.assert_awaited_once()


def test_read_stops_all_threads_after_a_source_failure(monkeypatch):
    monkeypatch.setattr(note_scan, "READ_WORKERS", 2)
    good = [f"Good/{number}.md" for number in range(100)]
    other_thread_reads = threading.Event()
    read = []

    def read_small_file(name, *_args, **_options):
        if name == "Bad.md":
            other_thread_reads.wait(FREE_PLACE_TIMEOUT_SECONDS)
            raise ConnectionError
        read.append(name)
        other_thread_reads.set()
        time.sleep(0.01)
        return Mock(size=0, created_at=None, modified_at=None, data=b"")

    root = Mock(spec=SmbDirectoryRoot)
    root.read.return_value.read_small_file.side_effect = read_small_file

    async def run():
        request = NoteReadRequest(version=1, paths=["Bad/Bad.md", *good])
        worker = NoteReadWorker(request, _backend(), _allowed, Mock())
        worker._put = Mock()
        await asyncio.to_thread(worker._scan, root, {})

    with pytest.raises(ConnectionError):
        asyncio.run(run())
    # Without the stop, the other thread reads its complete part, which is one half of the notes.
    assert 0 < len(read) < len(good) // 4


def test_read_opens_a_folder_one_time(note_server):
    _read("Team/Vault/Start.md", "Team/Vault/UPPER.MD", "Team/Vault/empty.md")
    assert sum(handle.path == "base\\Team\\Vault" for handle in note_server.handles) == 1
    assert all(handle.closed for handle in note_server.handles if hasattr(handle, "closed"))


def test_stream_starts_with_an_access_check(note_server):
    async def denied():
        return False

    records = _list(authorize=denied)
    assert [record["type"] for record in records] == ["end"]
    assert records[0]["reason"] == "access_lost"


def test_stream_checks_the_access_again_during_a_long_request(note_server, monkeypatch):
    monkeypatch.setattr(note_scan, "AUTHORIZATION_CHECK_SECONDS", 0.01)
    request = NoteListRequest(version=1, path="Team/Vault/Start.md", require_vault=True)
    allowed = True

    async def authorize():
        return allowed

    async def run():
        nonlocal allowed
        stream = stream_note_scan(lambda release: NoteListWorker(request, _backend(), authorize, release), "key")
        assert json.loads(await anext(stream))["type"] == "scope"
        allowed = False
        await asyncio.sleep(2 * note_scan.AUTHORIZATION_CHECK_SECONDS)
        return [json.loads(line) async for line in stream]

    assert [(record["type"], record.get("reason")) for record in asyncio.run(run())] == [("end", "access_lost")]


def test_waiting_request_sends_no_notes_if_the_user_lost_access(note_server, monkeypatch):
    monkeypatch.setattr(note_scan, "_admission", NoteScanAdmission(1))
    request = NoteReadRequest(version=1, paths=["Team/Vault/Start.md"])
    allowed = True

    async def authorize():
        return allowed

    async def run():
        nonlocal allowed

        def start():
            return stream_note_scan(lambda release: NoteReadWorker(request, _backend(), authorize, release), "key")

        first, second = start(), start()
        await anext(first)
        assert json.loads(await anext(second))["type"] == "waiting"
        allowed = False
        await first.aclose()
        return [json.loads(line) async for line in second]

    assert [(record["type"], record.get("reason")) for record in asyncio.run(run())] == [("end", "access_lost")]


def test_connection_failure_ends_the_stream():
    backend = _backend()
    backend.directory_search_context.side_effect = ConnectionError
    assert _list(backend=backend)[-1]["reason"] == "source_failure"


def test_second_request_of_an_account_waits_and_a_closed_one_frees_its_place(note_server, monkeypatch):
    monkeypatch.setattr(note_scan, "_admission", NoteScanAdmission(8))
    request = NoteListRequest(version=1, path="Team/Vault/Start.md", require_vault=True)

    async def run():
        def start():
            return stream_note_scan(lambda release: NoteListWorker(request, _backend(), _allowed, release), "key")

        first, second = start(), start()
        assert json.loads(await anext(first))["type"] == "scope"
        assert json.loads(await anext(second))["type"] == "waiting"
        await first.aclose()
        return [json.loads(line)["type"] async for line in second]

    assert asyncio.run(run()) == ["scope", "files", "end"]


def test_admission_keeps_the_order_and_the_limits():
    admission = NoteScanAdmission(2)
    first, same_key, second, third = (admission.enter(key) for key in ("a", "a", "b", "c"))
    release_first = first.try_start()
    assert release_first is not None
    assert same_key.try_start() is None
    release_second = second.try_start()
    assert release_second is not None
    assert third.try_start() is None
    release_first()
    # The earlier request of `a` can start now, so `c` must not take its place.
    assert third.try_start() is None
    assert same_key.try_start() is not None
    release_second()
    third.leave()
    assert admission.enter("d").try_start() is not None


def test_compressed_list_arrives_record_by_record_and_a_closed_one_frees_its_place(note_server, monkeypatch):
    monkeypatch.setattr(note_scan, "_admission", NoteScanAdmission(1))
    request = NoteListRequest(version=1, path="Team/Vault/Start.md", require_vault=True)

    async def run():
        def start():
            return stream_note_scan(lambda release: NoteListWorker(request, _backend(), _allowed, release), "key")

        stream, decompressor = gzip_stream(start()), zlib.decompressobj(wbits=GZIP_WINDOW_BITS)
        # The table shows its stored rows after the first record, so this record must not wait for the others.
        assert json.loads(decompressor.decompress(await anext(stream)))["type"] == "scope"
        await stream.aclose()
        async with asyncio.timeout(FREE_PLACE_TIMEOUT_SECONDS):
            compressed = b"".join([chunk async for chunk in gzip_stream(start())])
        lines = zlib.decompress(compressed, wbits=GZIP_WINDOW_BITS).splitlines()
        return [json.loads(line)["type"] for line in lines]

    # The worker of the closed request can need a moment to stop.
    assert [kind for kind in asyncio.run(run()) if kind != "waiting"] == ["scope", "files", "end"]


@pytest.mark.parametrize("encoding", ["gzip", "identity"])
def test_list_is_compressed_if_the_client_accepts_it(client, auth_headers_user, test_connection, note_server, monkeypatch, encoding):
    monkeypatch.setattr("app.api.note_scan.build_smb_backend", lambda _connection: _backend())
    body = {"version": 1, "path": "Team/Vault/Start.md", "require_vault": True}
    headers = {**auth_headers_user, "Accept-Encoding": encoding}
    response = client.post(f"/api/browse/{test_connection.id}/note-list/v1", headers=headers, json=body)
    assert response.headers.get("content-encoding", "identity") == encoding
    assert response.headers["cache-control"] == "no-store"
    assert [json.loads(line)["type"] for line in response.text.splitlines()] == ["scope", "files", "end"]


def test_endpoints_check_the_connection(client, auth_headers_user, test_connection, other_private_connection, monkeypatch):
    backend = _backend()
    backend.directory_search_context.side_effect = ConnectionError
    monkeypatch.setattr("app.api.note_scan.build_smb_backend", lambda _connection: backend)
    bodies = {
        "note-list": {"version": 1, "path": "Note.md", "require_vault": True},
        "note-read": {"version": 1, "paths": ["Note.md"]},
    }
    for route, body in bodies.items():
        url = f"/api/browse/{{}}/{route}/v1"
        assert client.post(url.format(test_connection.id), json=body).status_code == 401
        assert client.post(url.format(other_private_connection.id), headers=auth_headers_user, json=body).status_code == 404
        invalid = {key: ["a\\b.md"] if key == "paths" else "a\\b.md" if key == "path" else value for key, value in body.items()}
        assert client.post(url.format(test_connection.id), headers=auth_headers_user, json=invalid).status_code == 422
        response = client.post(url.format(test_connection.id), headers=auth_headers_user, json=body)
        assert response.headers["content-type"].startswith("application/x-ndjson")
        assert response.headers["cache-control"] == "no-store"
        assert json.loads(response.text) == {"type": "end", "reason": "source_failure", "path": None}
