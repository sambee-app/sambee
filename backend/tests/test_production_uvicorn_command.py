"""Verify that the production Uvicorn command supports transfer blocks."""

import importlib
import json
import shlex
from pathlib import Path
from unittest.mock import Mock

import pytest
from click.testing import CliRunner

from app.core.cross_backend_transfer_contract import MAX_BINARY_BLOCK_BYTES


def test_production_uvicorn_command(monkeypatch: pytest.MonkeyPatch) -> None:
    dockerfile = (Path(__file__).resolve().parents[2] / "Dockerfile").read_text(encoding="utf-8")
    command = json.loads([line.removeprefix("CMD ") for line in dockerfile.splitlines() if line.startswith("CMD ")][-1])
    assert command[:2] == ["sh", "-c"]
    _, separator, uvicorn_command = command[2].partition(" && exec ")
    assert separator
    executable, *arguments = shlex.split(uvicorn_command)
    assert executable == "uvicorn"

    uvicorn_cli = importlib.import_module("uvicorn.main")
    run = Mock()
    monkeypatch.setattr(uvicorn_cli, "run", run)
    result = CliRunner().invoke(uvicorn_cli.main, arguments)

    assert result.exit_code == 0, result.output
    assert run.call_count == 1
    assert run.call_args.kwargs["ws_max_size"] == MAX_BINARY_BLOCK_BYTES
    assert run.call_args.kwargs["ws_per_message_deflate"] is False
    # A user who reads for a while must not wait for a new connection.
    assert run.call_args.kwargs["timeout_keep_alive"] >= 60
