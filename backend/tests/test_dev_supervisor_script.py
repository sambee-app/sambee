"""Run the dev server supervisor in a temporary repository with stub commands."""

import os
import shutil
import signal
import subprocess
import sys
import time
from collections.abc import Callable, Iterator
from pathlib import Path

import pytest

SCRIPTS = Path(__file__).parents[2] / "scripts"
WAIT_SECONDS = 15
SETTLE_SECONDS = 1.5

# Each stub writes one line to $EVENTS. The server also starts a child process, as npm and the backend reloader do.
SERVER = """echo "serve $(cat "$LOCK")" >> "$EVENTS"
[ ! -e "$CRASH" ] || exit 3
sleep 300 &
echo $! > "$CHILD"
wait
"""
INSTALL = """echo "install $(cat "$LOCK")" >> "$EVENTS"
grep -q conflict "$LOCK" && exit 1
[ "$(cat "$LOCK")" != slow ] || sleep 300
[ "$(cat "$LOCK")" != late-stamp ] || { trap "" TERM; sleep 300; }
cat "$LOCK" > "$STAMP"
"""
IS_CURRENT = '[ "$(cat "$STAMP" 2>/dev/null)" = "$(cat "$LOCK")" ]'
STUBS = {
    "frontend": {
        "bin/node": f"{IS_CURRENT}\n",
        "bin/npm": f'if [ "$1" = ci ]; then\n{INSTALL}else\n{SERVER}fi\n',
    },
    "backend": {
        "scripts/setup-backend-venv": f"{IS_CURRENT} && exit 0\n{INSTALL}",
        "backend/.venv/bin/python": SERVER,
    },
}
LOCKFILES = {"frontend": "frontend/package-lock.json", "backend": "backend/requirements-dev.lock.txt"}


def wait_for(condition: Callable[[], bool], expected: str) -> None:
    deadline = time.monotonic() + WAIT_SECONDS
    while not condition():
        if time.monotonic() > deadline:
            pytest.fail(f"Timeout: {expected}")
        time.sleep(0.05)


def is_alive(pid: int) -> bool:
    try:
        return Path(f"/proc/{pid}/stat").read_text().rpartition(")")[2].split()[0] != "Z"
    except FileNotFoundError:
        return False


class Repository:
    def __init__(self, root: Path, service: str) -> None:
        self.root = root
        self.service = service
        self.lockfile = root / LOCKFILES[service]
        self.process: subprocess.Popen[str] | None = None
        for directory in ("scripts", "frontend", "backend", "bin"):
            (root / directory).mkdir()
        shutil.copy(SCRIPTS / "dev-supervisor.py", root / "scripts")
        for name, body in STUBS[service].items():
            stub = root / name
            stub.parent.mkdir(parents=True, exist_ok=True)
            stub.write_text(f"#!/bin/bash\n{body}")
            stub.chmod(0o755)
        (root / "frontend/package.json").write_text("{}")
        self.checkout("main")

    def checkout(self, lock: str) -> None:
        """Replace the lockfile as git does."""
        replacement = self.root / "replacement"
        replacement.write_text(lock)
        replacement.replace(self.lockfile)

    def start(self, *prefix: str) -> None:
        variables = {"LOCK": self.lockfile, **{name: self.root / name.lower() for name in ("EVENTS", "STAMP", "CHILD", "CRASH")}}
        with (self.root / "output").open("w") as output:
            self.process = subprocess.Popen(
                [*prefix, sys.executable, "-I", str(self.root / "scripts/dev-supervisor.py"), self.service],
                env={
                    **os.environ,
                    **{name: str(path) for name, path in variables.items()},
                    "PATH": f"{self.root / 'bin'}:{os.environ['PATH']}",
                },
                stdin=subprocess.DEVNULL,
                stdout=output,
                stderr=subprocess.STDOUT,
                text=True,
            )

    @property
    def events(self) -> list[str]:
        path = self.root / "events"
        return path.read_text().splitlines() if path.exists() else []

    @property
    def output(self) -> str:
        return (self.root / "output").read_text()

    def expect_events(self, *events: str) -> None:
        wait_for(lambda: self.events == list(events), f"expected {events}, got {self.events}\n{self.output}")

    def server_child(self) -> int:
        path = self.root / "child"
        wait_for(lambda: path.exists() and path.read_text().endswith("\n"), "the server did not start its child process")
        pid = int(path.read_text())
        path.unlink()
        return pid

    def wait(self) -> int:
        assert self.process
        return self.process.wait(WAIT_SECONDS)


@pytest.fixture
def make_repository(tmp_path: Path) -> Iterator[Callable[[str], Repository]]:
    repositories: list[Repository] = []

    def make(service: str) -> Repository:
        repositories.append(Repository(tmp_path, service))
        return repositories[-1]

    yield make
    for repository in repositories:
        if repository.process and repository.process.poll() is None:
            repository.process.terminate()
            repository.wait()


@pytest.mark.parametrize("service", ["frontend", "backend"])
def test_branch_change_installs_and_restarts_the_complete_server(make_repository: Callable[[str], Repository], service: str) -> None:
    repository = make_repository(service)
    repository.start()
    repository.expect_events("install main", "serve main")
    old_child = repository.server_child()

    repository.checkout("branch")
    repository.expect_events("install main", "serve main", "install branch", "serve branch")
    assert not is_alive(old_child)
    new_child = repository.server_child()
    assert is_alive(new_child)

    # The same content again, for example after `git checkout` of another branch and back, is not a change.
    repository.checkout("branch")
    time.sleep(SETTLE_SECONDS)
    assert len(repository.events) == 4

    assert repository.process
    repository.process.terminate()
    assert repository.wait() == 128 + signal.SIGTERM
    assert not is_alive(new_child)


def test_current_packages_are_not_installed_again(make_repository: Callable[[str], Repository]) -> None:
    repository = make_repository("frontend")
    (repository.root / "stamp").write_text("main")
    repository.start()
    repository.expect_events("serve main")


def test_failed_installation_waits_for_the_next_change(make_repository: Callable[[str], Repository]) -> None:
    repository = make_repository("frontend")
    repository.checkout("conflict")
    repository.start()
    wait_for(lambda: "could not be installed" in repository.output, "no message about the failed installation")
    time.sleep(SETTLE_SECONDS)
    assert repository.events == ["install conflict"]

    repository.checkout("resolved")
    repository.expect_events("install conflict", "install resolved", "serve resolved")


@pytest.mark.parametrize("service", ["frontend", "backend"])
def test_change_during_an_installation_installs_again(make_repository: Callable[[str], Repository], service: str) -> None:
    """The interrupted stub still writes its stamp from the new lockfile, which npm can also do at the end of `npm ci`."""
    repository = make_repository(service)
    repository.checkout("late-stamp")
    repository.start()
    repository.expect_events("install late-stamp")
    repository.checkout("branch")
    repository.expect_events("install late-stamp", "install branch", "serve branch")


def test_stopped_server_does_not_start_again(make_repository: Callable[[str], Repository]) -> None:
    repository = make_repository("frontend")
    (repository.root / "crash").touch()
    repository.start()
    assert repository.wait() == 3
    assert repository.events == ["install main", "serve main"]
    assert "exit code 3" in repository.output


def test_stop_request_ends_an_installation(make_repository: Callable[[str], Repository]) -> None:
    repository = make_repository("backend")
    repository.checkout("slow")
    repository.start()
    repository.expect_events("install slow")
    assert repository.process
    repository.process.send_signal(signal.SIGINT)
    assert repository.wait() == 128 + signal.SIGINT
    assert not (repository.root / "stamp").exists()


def test_missing_command_gives_an_actionable_error(make_repository: Callable[[str], Repository]) -> None:
    repository = make_repository("backend")
    (repository.root / "backend/.venv/bin/python").unlink()
    repository.start()
    assert repository.wait() == 1
    assert "Correct the problem, then start the server again." in repository.output


@pytest.mark.parametrize("nohup", [False, True])
def test_closed_terminal_stops_the_server_unless_nohup_is_used(make_repository: Callable[[str], Repository], nohup: bool) -> None:
    repository = make_repository("frontend")
    repository.start(*(["nohup"] if nohup else []))
    child = repository.server_child()
    assert repository.process
    repository.process.send_signal(signal.SIGHUP)
    if nohup:
        time.sleep(SETTLE_SECONDS)
        assert repository.process.poll() is None
        assert is_alive(child)
    else:
        assert repository.wait() == 128 + signal.SIGHUP
        assert not is_alive(child)


@pytest.mark.parametrize("service", ["frontend", "backend"])
def test_start_scripts_use_the_supervisor(service: str) -> None:
    assert f"exec /workspace/scripts/dev-supervisor.py {service}\n" in (SCRIPTS / f"start-{service}").read_text()


def test_backend_setup_works_with_its_own_python_first_in_path(tmp_path: Path) -> None:
    """The VS Code tasks put `.venv/bin` first in PATH, and the setup script deletes `.venv`."""
    (tmp_path / "scripts").mkdir()
    (tmp_path / "backend").mkdir()
    script = tmp_path / "scripts/setup-backend-venv"
    shutil.copy(SCRIPTS / "setup-backend-venv", script)
    (tmp_path / "backend/requirements-dev.lock.txt").write_text("# no packages\n")
    environment = tmp_path / "backend/.venv"
    subprocess.run([sys.executable, "-m", "venv", "--without-pip", str(environment)], check=True)
    old_marker = environment / "old"
    old_marker.touch()

    result = subprocess.run(
        [str(script)],
        env={
            **os.environ,
            "PATH": f"{environment / 'bin'}:{os.environ['PATH']}",
            "PIP_NO_INDEX": "1",
            "PIP_DISABLE_PIP_VERSION_CHECK": "1",
        },
        capture_output=True,
        text=True,
    )

    assert result.returncode == 0, result.stdout + result.stderr
    assert not old_marker.exists()
    assert (environment / ".requirements-dev.lock.sha256").exists()
