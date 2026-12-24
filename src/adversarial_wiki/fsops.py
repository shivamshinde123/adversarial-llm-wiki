"""Crash-safe filesystem helpers: retrying renames, atomic writes, staged swaps.

Windows refuses to rename or replace a path while another process holds a
file inside it open without delete sharing (antivirus scanners, search
indexers, Obsidian). Those holds are usually brief, so every rename and
delete here retries with a short exponential backoff before giving up with
an error that names the path and says what to do.

``staged_dir`` is the building block for atomic compiles: the caller writes
a complete new directory next to the live one and it replaces the live one
only when the caller's block finishes without an exception. A failure or
cancellation part-way through leaves the live directory untouched.
"""

from __future__ import annotations

import errno
import logging
import os
import shutil
import sys
import tempfile
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import TypeVar

from adversarial_wiki.errors import WikiSwapError

logger = logging.getLogger(__name__)

#: Delays (seconds) between attempts of a rename or delete that failed with a
#: sharing or permission error. Six retries wait about 3 seconds in total.
RETRY_DELAYS: tuple[float, ...] = (0.05, 0.1, 0.2, 0.4, 0.8, 1.6)

STAGING_SUFFIX = ".staging"
PREVIOUS_SUFFIX = ".previous"

_T = TypeVar("_T")

# errno values that mean "busy or locked right now", worth retrying. On
# Windows a sharing violation surfaces as PermissionError (EACCES) with
# winerror 5 or 32.
_RETRYABLE_ERRNOS = frozenset({errno.EACCES, errno.EBUSY, errno.EPERM})
# Windows error codes: access denied, sharing violation, lock violation,
# directory not empty (a delete inside it is still pending).
_RETRYABLE_WINERRORS = frozenset({5, 32, 33, 145})


def _is_retryable(exc: OSError) -> bool:
    if isinstance(exc, PermissionError):
        return True
    if getattr(exc, "winerror", None) in _RETRYABLE_WINERRORS:
        return True
    return exc.errno in _RETRYABLE_ERRNOS


def retry_os(
    action: Callable[[], _T],
    *,
    delays: tuple[float, ...] | None = None,
    sleep: Callable[[float], None] = time.sleep,
) -> _T:
    """Run ``action``, retrying on transient sharing or permission errors.

    Args:
        action: Zero-argument callable doing one filesystem operation.
        delays: Waits between attempts; defaults to :data:`RETRY_DELAYS`.
        sleep: Injected for tests.

    Returns:
        Whatever ``action`` returns.

    Raises:
        OSError: The last error once the retries are used up, or at once for
            errors that retrying cannot fix (for example a missing path).
    """
    waits = RETRY_DELAYS if delays is None else delays
    for attempt in range(len(waits) + 1):
        try:
            return action()
        except OSError as exc:
            if attempt >= len(waits) or not _is_retryable(exc):
                raise
            logger.debug("retrying after %s (attempt %d)", exc, attempt + 1)
            sleep(waits[attempt])
    raise AssertionError("unreachable")  # pragma: no cover


def rename_with_retry(src: Path, dst: Path) -> None:
    """``os.replace(src, dst)`` with :func:`retry_os` backoff."""
    retry_os(lambda: os.replace(src, dst))


def remove_tree(path: Path) -> None:
    """Delete a directory tree, retrying while files in it are held open.

    Read-only files (common on Windows after a copy) are made writable and
    deleted. A missing path is not an error.
    """
    def _clear_readonly(func: Callable[..., object], p: str, _exc: object) -> None:
        # Clear the read-only bit and try once more; a second failure
        # propagates so retry_os can back off.
        os.chmod(p, 0o700)
        func(p)

    def _remove() -> None:
        if not path.exists() and not path.is_symlink():
            return
        if path.is_symlink() or path.is_file():
            path.unlink()
            return
        if sys.version_info >= (3, 12):
            shutil.rmtree(path, onexc=_clear_readonly)
        else:  # pragma: no cover - Python 3.11
            shutil.rmtree(path, onerror=_clear_readonly)

    retry_os(_remove)


def atomic_write_text(path: Path, text: str, *, encoding: str = "utf-8") -> None:
    """Write ``text`` to ``path`` so readers see either the old or new file.

    The text goes to a temporary file in the same directory, is flushed to
    disk, and then replaces ``path`` in one rename (retried on Windows
    sharing errors). A crash never leaves a half-written ``path``.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding=encoding, newline="") as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        rename_with_retry(tmp, path)
    except BaseException:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise


def recover_dir(target: Path) -> None:
    """Restore ``target`` if a previous swap was interrupted.

    A crash between the two renames of :func:`swap_in` leaves the old
    contents at ``<target>.previous`` and nothing at ``target``; this moves
    them back. A leftover ``.previous`` next to a live ``target`` is simply
    deleted. Leftover staging directories are not touched here.
    """
    previous = target.with_name(target.name + PREVIOUS_SUFFIX)
    if not previous.exists():
        return
    if not target.exists():
        logger.warning("restoring %s from interrupted swap", target)
        rename_with_retry(previous, target)
    else:
        remove_tree(previous)


def _cleanup_error(target: Path, exc: OSError, staging: Path | None = None) -> WikiSwapError:
    """Build the error for a leftover from an earlier compile that cannot be cleaned up."""
    where = f" The new build is in {staging}." if staging is not None else ""
    return WikiSwapError(
        f"Could not prepare {target}: {exc.strerror or exc} ({exc.filename or target}). "
        "A file left over from an earlier compile is probably open in another program "
        "(an editor such as Obsidian, a file browser, or a virus scanner). Close it and "
        f"compile again. The previous contents are unchanged.{where}"
    )


def swap_in(staging: Path, target: Path) -> None:
    """Replace directory ``target`` with ``staging`` as atomically as possible.

    Steps: move the live ``target`` aside to ``<target>.previous``, move
    ``staging`` to ``target``, then delete ``.previous``. Each rename is
    retried on transient Windows sharing errors. If the second rename still
    fails, the old directory is moved back so ``target`` keeps its previous
    contents, and ``staging`` is left in place with the new contents.

    Raises:
        WikiSwapError: If ``target`` could not be replaced, including when a
            leftover ``.previous`` directory cannot be cleaned up first. The
            message says which path is held open and where the new contents are.
    """
    previous = target.with_name(target.name + PREVIOUS_SUFFIX)
    try:
        recover_dir(target)
    except OSError as exc:
        raise _cleanup_error(target, exc, staging) from exc

    moved_aside = False
    if target.exists():
        try:
            rename_with_retry(target, previous)
        except OSError as exc:
            raise WikiSwapError(
                f"Could not replace {target}: {exc.strerror or exc}. A file in it "
                "is probably open in another program (an editor such as Obsidian, "
                "a file browser, or a virus scanner). Close it and compile again. "
                f"The previous contents are unchanged; the new build is in {staging}."
            ) from exc
        moved_aside = True

    try:
        rename_with_retry(staging, target)
    except OSError as exc:
        if moved_aside:
            try:
                rename_with_retry(previous, target)
            except OSError:  # pragma: no cover - double failure, reported below
                logger.error("could not restore %s from %s", target, previous)
                raise WikiSwapError(
                    f"Could not move the new build into {target} ({exc.strerror or exc}) "
                    f"and could not restore the previous contents from {previous}. "
                    f"Rename {previous} back to {target.name} by hand; the new build is in {staging}."
                ) from exc
        raise WikiSwapError(
            f"Could not move the new build into {target}: {exc.strerror or exc}. "
            "Close any program using files in it and compile again. "
            f"The previous contents are unchanged; the new build is in {staging}."
        ) from exc

    if moved_aside:
        try:
            remove_tree(previous)
        except OSError as exc:
            # The swap itself succeeded; the next swap or recover_dir call
            # deletes the leftover.
            logger.warning("could not delete %s: %s", previous, exc)


@contextmanager
def staged_dir(target: Path) -> Iterator[Path]:
    """Build a replacement for directory ``target`` and swap it in on success.

    Yields an empty ``<target>.staging`` directory (any leftover from an
    earlier crash is deleted first, and an interrupted swap is recovered).
    When the ``with`` block finishes, :func:`swap_in` replaces ``target``
    with it. When the block raises (including ``Cancelled`` and
    ``KeyboardInterrupt``), the staging directory is deleted and ``target``
    is left exactly as it was.

    Callers must hold the topic lock so two processes never share a
    staging directory.

    Raises:
        WikiSwapError: If a leftover ``.staging`` or ``.previous`` directory
            cannot be cleaned up (typically a file in it is held open), or
            if :func:`swap_in` cannot replace ``target``.
    """
    staging = target.with_name(target.name + STAGING_SUFFIX)
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        recover_dir(target)
        remove_tree(staging)
        staging.mkdir()
    except OSError as exc:
        raise _cleanup_error(target, exc) from exc
    try:
        yield staging
    except BaseException:
        try:
            remove_tree(staging)
        except OSError as exc:
            logger.warning("could not delete staging directory %s: %s", staging, exc)
        raise
    swap_in(staging, target)
