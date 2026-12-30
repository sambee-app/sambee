"""A worker thread that reads one SMB source and sends its results to a response through a bounded queue."""

import asyncio
import logging
import threading
import time
from collections.abc import Awaitable, Callable, Mapping
from concurrent.futures import Executor
from concurrent.futures import TimeoutError as FutureTimeout
from typing import Any

from app.storage.smb import SMBBackend

logger = logging.getLogger(__name__)
QUEUE_WAIT_SECONDS = 0.1


class WorkerStopped(Exception):
    """The response ended, or the time limit was reached."""


class SmbSourceWorker[Item]:
    """Own the storage work of one response. The thread always finishes its cleanup, also if the response ends early."""

    def __init__(
        self, backend: SMBBackend, authorize: Callable[[], Awaitable[bool]], executor: Executor, *, max_seconds: float, queue_size: int
    ) -> None:
        self.backend = backend
        self.authorize = authorize
        self.deadline = time.monotonic() + max_seconds
        self._executor = executor
        self._stop = threading.Event()
        self._loop = asyncio.get_running_loop()
        self._queue: asyncio.Queue[Item] = asyncio.Queue(maxsize=queue_size)
        self._task: asyncio.Future[None] | None = None

    def stop(self) -> None:
        self._stop.set()

    def _check(self) -> None:
        if self._stop.is_set() or time.monotonic() >= self.deadline:
            raise WorkerStopped()

    def _put(self, item: Item) -> None:
        self._check()
        pending = asyncio.run_coroutine_threadsafe(self._queue.put(item), self._loop)
        try:
            while True:
                try:
                    pending.result(timeout=QUEUE_WAIT_SECONDS)
                    return
                except FutureTimeout:
                    self._check()
        except BaseException:
            pending.cancel()
            raise

    async def _execute(self) -> None:
        try:
            async with self.backend.directory_search_context() as (source_path, session):
                future = self._loop.run_in_executor(self._executor, self._run, source_path, session)
                try:
                    await asyncio.shield(future)
                except asyncio.CancelledError:
                    self.stop()
                    await asyncio.shield(future)
                    raise
        except Exception as error:
            logger.error("SMB source connection failed (%s). Check source access and retry.", type(error).__name__)
            if not self._stop.is_set():
                await self._queue.put(self._failure())
        finally:
            self._release()

    def _run(self, source_path: str, session: Mapping[str, Any]) -> None:
        """Read the source in the worker thread."""
        raise NotImplementedError

    def _failure(self) -> Item:
        """The item that ends the response after a connection failure."""
        raise NotImplementedError

    def _release(self) -> None:
        """Return the admission after all storage work and cleanup has finished."""
        raise NotImplementedError
