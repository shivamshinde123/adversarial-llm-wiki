"""Per-topic lock so two processes never compile the same topic at once.

The CLI and the desktop app can both point at the same ``topics/`` folder.
Before a compile touches ``wiki/``, it takes ``<topic>/.compile.lock``:

- The lock is an operating-system file lock (``flock`` on Linux and macOS,
  ``LockFile`` via ``msvcrt.locking`` on Windows) held on an open handle.
  The OS releases it the moment the holding process exits or crashes, so
  a killed compile never leaves a lock that blocks the next one.
- While held, the file contains JSON naming the holder (``pid``, ``host``,
  ``started`` in UTC, ``purpose``). A second compile reads it and fails
  fast with :class:`~adversarial_wiki.errors.TopicLocked`, whose message
  names the holder and says how to clear the lock by hand.

Stale-lock policy: on release the holder empties the file (the file itself
stays, because deleting a lock file that another process may be opening is
racy). A lock file that still holds JSON but is not OS-locked was left by a
process that died mid-compile; the next compile takes it over and reports
a warning naming the dead holder. If the holder is alive but stuck, or the
OS lock is unreliable (some network drives), the error tells the user to
stop that process or delete the lock file.

The lock is re-entrant within one thread, so ``compile_wiki`` and
``run_research`` can each take it while the CLI holds it around a whole
compile.
"""

from __future__ import annotations

import json
import logging
import os
import socket
import sys
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path

from adversarial_wiki.errors import TopicLocked, WikiError
from adversarial_wiki.reporting import Reporter

logger = logging.getLogger(__name__)

#: Lock file name inside each topic directory.
LOCK_FILENAME = ".compile.lock"

# Windows locks a byte range; locking a byte far past the metadata keeps the
# metadata readable by the process that is refused the lock. Locking past
# the end of the file is allowed and does not grow it.
_WINDOWS_LOCK_OFFSET = 1 << 30

_held: dict[tuple[str, int], list[int]] = {}  # (lock path, thread id) -> [fd, depth]
_held_guard = threading.Lock()


def lock_path(topic_dir: Path) -> Path:
    """Return the lock file path for a topic directory."""
    return topic_dir / LOCK_FILENAME


def _try_os_lock(fd: int) -> None:
    """Take an exclusive, non-blocking OS lock on ``fd`` or raise OSError."""
    if sys.platform == "win32":
        import msvcrt

        os.lseek(fd, _WINDOWS_LOCK_OFFSET, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
    else:
        import fcntl

        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)


def _os_unlock(fd: int) -> None:
    if sys.platform == "win32":
        import msvcrt

        os.lseek(fd, _WINDOWS_LOCK_OFFSET, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
    else:
        import fcntl

        fcntl.flock(fd, fcntl.LOCK_UN)


def _read_fd(fd: int) -> bytes:
    os.lseek(fd, 0, os.SEEK_SET)
    chunks: list[bytes] = []
    while True:
        chunk = os.read(fd, 65536)
        if not chunk:
            return b"".join(chunks)
        chunks.append(chunk)


def read_lock_info(path: Path) -> dict | None:
    """Return the holder metadata in a lock file, or None if empty/unreadable."""
    try:
        raw = path.read_bytes()
    except OSError:
        return None
    return _parse_info(raw)


def _parse_info(raw: bytes) -> dict | None:
    if not raw.strip():
        return None
    try:
        info = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None
    return info if isinstance(info, dict) else None


def _describe_holder(info: dict | None) -> str:
    if not info:
        return "holder unknown"
    return (
        f"pid {info.get('pid', '?')} on host '{info.get('host', '?')}', "
        f"started {info.get('started', '?')}"
    )


@contextmanager
def topic_lock(
    topic_dir: Path,
    *,
    purpose: str = "compile",
    reporter: Reporter | None = None,
) -> Iterator[Path]:
    """Hold the per-topic lock for the duration of the ``with`` block.

    Args:
        topic_dir: Topic root; created if missing.
        purpose: Short label written into the lock file (for messages).
        reporter: Receives a ``warning`` when a stale lock left by a dead
            process is taken over.

    Yields:
        The lock file path.

    Raises:
        TopicLocked: If another process (or another thread of this one)
            holds the lock. Raised immediately; there is no waiting.
    """
    topic_dir.mkdir(parents=True, exist_ok=True)

    def busy(path: Path, holder: str) -> WikiError:
        return TopicLocked(
            f"Topic '{topic_dir.name}' is already being compiled ({holder}). "
            "Wait for that compile to finish or stop it, then try again. "
            f"If no compile is running, delete {path} and try again."
        )

    with file_lock(
        lock_path(topic_dir), busy=busy, label=f"topic '{topic_dir.name}'",
        purpose=purpose, reporter=reporter,
    ) as path:
        yield path


@contextmanager
def file_lock(
    path: Path,
    *,
    busy: Callable[[Path, str], WikiError],
    label: str,
    purpose: str,
    reporter: Reporter | None = None,
) -> Iterator[Path]:
    """Hold an exclusive OS lock on ``path`` (see the module docstring).

    Args:
        path: Lock file; its parent directory must exist.
        busy: Builds the error raised when the lock is held elsewhere, from
            the lock path and a description of the holder.
        label: Names what is locked, in the stale-lock warning.
        purpose: Short label written into the lock file.
        reporter: Receives the stale-lock warning.
    """
    key = (str(path.resolve()), threading.get_ident())

    with _held_guard:
        entry = _held.get(key)
        if entry is not None:
            entry[1] += 1
    if entry is not None:
        try:
            yield path
        finally:
            with _held_guard:
                entry[1] -= 1
        return

    # O_BINARY (Windows only) stops the C runtime translating newlines.
    fd = os.open(path, os.O_RDWR | os.O_CREAT | getattr(os, "O_BINARY", 0), 0o644)
    try:
        _try_os_lock(fd)
    except OSError as exc:
        os.close(fd)
        raise busy(path, _describe_holder(read_lock_info(path))) from exc

    try:
        stale = _parse_info(_read_fd(fd))
        if stale is not None:
            message = (
                f"took over a stale lock on {label} "
                f"({_describe_holder(stale)}); that process is no longer running."
            )
            logger.warning(message)
            if reporter is not None:
                reporter.warning(message)
        info = {
            "pid": os.getpid(),
            "host": socket.gethostname(),
            "started": datetime.now(UTC).strftime("%Y-%m-%d %H:%M:%S UTC"),
            "purpose": purpose,
        }
        os.lseek(fd, 0, os.SEEK_SET)
        os.ftruncate(fd, 0)
        os.write(fd, json.dumps(info).encode("utf-8"))
        os.fsync(fd)
    except BaseException:
        _release(fd)
        raise

    with _held_guard:
        _held[key] = [fd, 1]
    try:
        yield path
    finally:
        with _held_guard:
            del _held[key]
        _release(fd)


def _release(fd: int) -> None:
    """Empty the lock file, drop the OS lock and close the handle."""
    try:
        os.lseek(fd, 0, os.SEEK_SET)
        os.ftruncate(fd, 0)
    except OSError as exc:  # pragma: no cover - best effort
        logger.debug("could not empty lock file: %s", exc)
    try:
        _os_unlock(fd)
    except OSError as exc:  # pragma: no cover - closing releases it anyway
        logger.debug("could not unlock: %s", exc)
    finally:
        os.close(fd)
