"""Progress reporting and cooperative cancellation for library callers.

Library modules never print or prompt directly. They emit events through a
``Reporter`` and check a ``CancelToken`` before every LLM, search and fetch
step. Front ends supply their own implementations:

- the CLI uses ``adversarial_wiki.console.ConsoleReporter``, which prints the
  same lines the CLI has always printed;
- the desktop helper process can forward the same events as structured
  messages and set the token from another thread to stop a job.

Event methods (all return ``None``):

``stage(name, message, *, side=None)``
    A pipeline step starts or reports a status line. ``name`` is a stable
    machine-readable identifier (for example ``"search"``); ``message`` is
    the human-readable text without indentation or side prefix.
``progress(name, current, total, *, side=None)``
    Numeric progress within a step (for example article 3 of 8). Purely
    informational; the console reporter does not print it.
``warning(message, *, side=None)``
    A recoverable problem (a URL could not be fetched, a search failed).
``log(message)``
    A verbatim block of output text (the debate display, the lint report).
"""

from __future__ import annotations

import threading
from collections.abc import Callable
from typing import Protocol, runtime_checkable

from adversarial_wiki.errors import Cancelled

#: Answer source for the interactive clarifying-questions loop. Called with
#: the prompt text and the default answer; returns the user's answer.
AskFn = Callable[[str, str], str]


@runtime_checkable
class Reporter(Protocol):
    """Receives progress events from library code. See the module docstring."""

    def stage(self, name: str, message: str, *, side: str | None = None) -> None: ...

    def progress(self, name: str, current: int, total: int, *, side: str | None = None) -> None: ...

    def warning(self, message: str, *, side: str | None = None) -> None: ...

    def log(self, message: str) -> None: ...


class NullReporter:
    """Reporter that discards every event."""

    def stage(self, name: str, message: str, *, side: str | None = None) -> None:
        pass

    def progress(self, name: str, current: int, total: int, *, side: str | None = None) -> None:
        pass

    def warning(self, message: str, *, side: str | None = None) -> None:
        pass

    def log(self, message: str) -> None:
        pass


class CancelToken:
    """Thread-safe flag a caller sets to stop a running job.

    Library code calls :func:`checkpoint` before each LLM, search and fetch
    step; once the token is set, the next checkpoint raises
    :class:`~adversarial_wiki.errors.Cancelled`. Work already in flight (one
    HTTP request) is allowed to finish.
    """

    def __init__(self) -> None:
        self._event = threading.Event()

    def cancel(self) -> None:
        """Request cancellation. Safe to call from any thread, more than once."""
        self._event.set()

    @property
    def cancelled(self) -> bool:
        """True once :meth:`cancel` has been called."""
        return self._event.is_set()

    def raise_if_cancelled(self) -> None:
        """Raise ``Cancelled`` if :meth:`cancel` has been called."""
        if self._event.is_set():
            raise Cancelled()


def checkpoint(cancel: CancelToken | None) -> None:
    """Raise ``Cancelled`` if ``cancel`` is set; do nothing when it is None."""
    if cancel is not None:
        cancel.raise_if_cancelled()


def resolve_reporter(reporter: Reporter | None) -> Reporter:
    """Return ``reporter``, or the console reporter when none was given.

    Defaulting to the console keeps direct library calls (and the existing
    tests) behaving exactly as before the reporter existed: output goes to
    the terminal and the debate loop prompts on stdin. Non-CLI callers pass
    their own reporter and never touch the terminal.
    """
    if reporter is not None:
        return reporter
    # Imported lazily so library modules do not depend on the CLI layer
    # unless a caller relies on the console default.
    from adversarial_wiki.console import ConsoleReporter

    return ConsoleReporter()


def resolve_ask(reporter: Reporter, ask: AskFn | None) -> AskFn | None:
    """Return the answer source for the debate loop.

    Uses ``ask`` if given, else the reporter's own ``ask`` method if it has
    one (the console reporter does). Returns None when neither exists, which
    means the caller is non-interactive and the loop is skipped.
    """
    if ask is not None:
        return ask
    return getattr(reporter, "ask", None)
