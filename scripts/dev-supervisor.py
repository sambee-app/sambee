#!/usr/local/bin/python -I
"""Run a dev server and keep its installed packages equal to the lockfile.

A branch change can replace the lockfile while the dev server runs. The server cannot repair this itself, because
an installation replaces the files that it runs from. This supervisor stops the server, installs the locked packages,
and starts the server again.

It uses only the standard library and the system Python, because it must also run while `backend/.venv` is replaced.
It keeps its own code in memory, so it also works on branches that do not contain it. Use only commands here that
exist on older branches.
"""

from __future__ import annotations

import argparse
import os
import signal
import subprocess
import sys
import time
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FRONTEND = ROOT / "frontend"
BACKEND = ROOT / "backend"
POLL_SECONDS = 0.5
STOP_GRACE_SECONDS = 5.0
KILL_GRACE_SECONDS = 2.0
STOP_POLL_SECONDS = 0.05
SIGNAL_EXIT_BASE = 128
STOP_SIGNALS = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)

type DependencyInputs = tuple[bytes | None, ...]


@dataclass(frozen=True)
class Service:
    """One dev server. `install` must do nothing if the installed packages are current."""

    name: str
    directory: Path
    dependency_files: tuple[Path, ...]
    install_stamp: Path
    install: tuple[str, ...]
    server: tuple[str, ...]
    environment: dict[str, str] = field(default_factory=dict)


def path_list(first: Path, variable: str) -> str:
    """Put one directory before the current entries of a path variable."""
    return os.pathsep.join(filter(None, (str(first), os.environ.get(variable))))


SERVICES = {
    service.name: service
    for service in (
        Service(
            name="frontend",
            directory=FRONTEND,
            dependency_files=(FRONTEND / "package.json", FRONTEND / "package-lock.json"),
            install_stamp=FRONTEND / "node_modules/.dependencies.sha256",
            install=("sh", "-c", "node scripts/dependency-state.mjs --check || (echo 'Installing the locked packages...' && npm ci)"),
            server=("npm", "run", "dev"),
        ),
        Service(
            name="backend",
            directory=BACKEND,
            dependency_files=(BACKEND / "requirements-dev.lock.txt",),
            install_stamp=BACKEND / ".venv/.requirements-dev.lock.sha256",
            install=(str(ROOT / "scripts/setup-backend-venv"),),
            server=(str(BACKEND / ".venv/bin/python"), str(ROOT / "scripts/run-backend-dev.py")),
            environment={
                "PYTHONPATH": path_list(BACKEND, "PYTHONPATH"),
                # On older branches, setup-backend-venv runs the first `python` in PATH. That must not be the one it deletes.
                "PATH": path_list(Path(sys.executable).parent, "PATH"),
            },
        ),
    )
}


def read_if_present(path: Path) -> bytes | None:
    """Git deletes a file before it writes the new one, so a missing file is a normal temporary state."""
    try:
        return path.read_bytes()
    except FileNotFoundError:
        return None


class StopRequested(Exception):
    """The user or the system asked the supervisor to stop."""


def group_exists(group: int) -> bool:
    try:
        os.killpg(group, 0)
    except ProcessLookupError:
        return False
    return True


def stop_group(process: subprocess.Popen[bytes]) -> None:
    """Stop a process and its children. npm and the backend reloader start child processes."""
    for stop_signal, grace_seconds in ((signal.SIGTERM, STOP_GRACE_SECONDS), (signal.SIGKILL, KILL_GRACE_SECONDS)):
        deadline = time.monotonic() + grace_seconds
        try:
            os.killpg(process.pid, stop_signal)
        except ProcessLookupError:
            pass
        # Reap the first process, because the group exists until then.
        while process.poll() is None or group_exists(process.pid):
            if time.monotonic() >= deadline:
                break
            time.sleep(STOP_POLL_SECONDS)
        else:
            return
    raise RuntimeError(f"Process group {process.pid} did not stop. Stop it manually with: kill -KILL -- -{process.pid}")


class Supervisor:
    def __init__(self, service: Service) -> None:
        self.service = service
        self.stop_signal: int | None = None

    def log(self, message: str) -> None:
        print(f"[{self.service.name} supervisor] {message}", flush=True)

    def handle_signals(self) -> None:
        for stop_signal in STOP_SIGNALS:
            # `nohup` ignores SIGHUP. Keep that, or the server stops when the terminal closes.
            if signal.getsignal(stop_signal) is not signal.SIG_IGN:
                signal.signal(stop_signal, self.request_stop)

    def request_stop(self, signal_number: int, _frame: object) -> None:
        self.stop_signal = signal_number

    def pause(self) -> None:
        """Wait for one interval. All loops use this, so a stop request always ends them."""
        time.sleep(POLL_SECONDS)
        if self.stop_signal is not None:
            raise StopRequested

    def read_inputs(self) -> DependencyInputs:
        return tuple(read_if_present(path) for path in self.service.dependency_files)

    def settled_inputs(self) -> DependencyInputs:
        """Wait until the dependency files stay the same, because git writes them one after the other."""
        previous = self.read_inputs()
        while True:
            self.pause()
            current = self.read_inputs()
            if current == previous:
                return current
            previous = current

    @contextmanager
    def running(self, command: tuple[str, ...]) -> Iterator[subprocess.Popen[bytes]]:
        """Run a command in its own process group, and stop the complete group at the end."""
        process = subprocess.Popen(
            command, cwd=self.service.directory, env={**os.environ, **self.service.environment}, start_new_session=True
        )
        try:
            yield process
        finally:
            stop_group(process)

    def run_until_change(self, command: tuple[str, ...], inputs: DependencyInputs) -> int | None:
        """Return the exit code of a command, or None if the dependency files changed. A change stops the command."""
        with self.running(command) as process:
            while True:
                exit_code = process.poll()
                if self.read_inputs() != inputs:
                    return None
                if exit_code is not None:
                    return exit_code
                self.pause()

    def run(self) -> int:
        """Install and serve in a loop. Return the exit code if the server stops by itself or on request."""
        file_names = " or ".join(path.name for path in self.service.dependency_files)
        try:
            while True:
                inputs = self.settled_inputs()
                install_result = self.run_until_change(self.service.install, inputs)
                if install_result is None:
                    # npm installs from the old files, but the stamp can already describe the new files.
                    self.service.install_stamp.unlink(missing_ok=True)
                elif install_result != 0:
                    self.log(
                        "The packages could not be installed, so the server does not run. Read the error shown above. "
                        f"The next attempt starts when {file_names} changes. To try again now, start the server again."
                    )
                    while self.read_inputs() == inputs:
                        self.pause()
                else:
                    exit_code = self.run_until_change(self.service.server, inputs)
                    # A branch change can stop the server before git writes the dependency files.
                    if exit_code is not None and self.settled_inputs() == inputs:
                        self.log(
                            f"The server stopped with exit code {exit_code}. Correct the error shown above, then start the server again."
                        )
                        return exit_code if exit_code >= 0 else SIGNAL_EXIT_BASE - exit_code
                self.log(f"{file_names} changed. The server starts again after a check of the installed packages.")
        except StopRequested:
            assert self.stop_signal is not None
            return SIGNAL_EXIT_BASE + self.stop_signal


def main() -> int:
    parser = argparse.ArgumentParser(description="Run a dev server and install the locked packages when they change.")
    parser.add_argument("service", choices=sorted(SERVICES))
    supervisor = Supervisor(SERVICES[parser.parse_args().service])
    supervisor.handle_signals()
    try:
        return supervisor.run()
    except (OSError, RuntimeError) as error:
        supervisor.log(f"Stopped because of an error: {error}. Correct the problem, then start the server again.")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
