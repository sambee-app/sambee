"""Limits the number of note requests that run at the same time. Other requests wait for their turn."""

from collections.abc import Callable
from threading import Lock


class NoteScanAdmission:
    """Run one request for each account and connection. Waiting requests start in the order of their arrival."""

    def __init__(self, maximum: int) -> None:
        self._maximum = maximum
        self._lock = Lock()
        self._active: set[object] = set()
        self._waiting: dict[object, object] = {}

    def enter(self, key: object) -> "NoteScanTicket":
        ticket = object()
        with self._lock:
            self._waiting[ticket] = key
        return NoteScanTicket(self, ticket)

    def _try_start(self, ticket: object) -> Callable[[], None] | None:
        with self._lock:
            key = self._waiting[ticket]
            earlier_keys = []
            for waiting, waiting_key in self._waiting.items():
                if waiting is ticket:
                    break
                earlier_keys.append(waiting_key)
            ready = {waiting_key for waiting_key in earlier_keys if waiting_key not in self._active}
            if key in self._active or key in earlier_keys or len(self._active) + len(ready) >= self._maximum:
                return None
            del self._waiting[ticket]
            self._active.add(key)
        return lambda: self._release(key)

    def _release(self, key: object) -> None:
        with self._lock:
            self._active.discard(key)

    def _leave(self, ticket: object) -> None:
        with self._lock:
            self._waiting.pop(ticket, None)


class NoteScanTicket:
    """A place in the queue."""

    def __init__(self, admission: NoteScanAdmission, ticket: object) -> None:
        self._admission = admission
        self._ticket = ticket

    def try_start(self) -> Callable[[], None] | None:
        """Return the function that ends the request, or None if the request must wait."""
        return self._admission._try_start(self._ticket)

    def leave(self) -> None:
        self._admission._leave(self._ticket)
