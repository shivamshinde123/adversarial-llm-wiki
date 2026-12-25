"""Tests for atomic compiles, Windows-safe renames and the per-topic lock (issue 23).

Every LLM, search and fetch call is mocked; nothing reaches the network.
"""

from __future__ import annotations

import errno
import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path
from unittest.mock import patch

import pytest
from click.testing import CliRunner

from adversarial_wiki import fsops
from adversarial_wiki.cli import cli
from adversarial_wiki.compiler import compile_wiki
from adversarial_wiki.errors import Cancelled, LLMError, TopicLocked, WikiSwapError
from adversarial_wiki.fsops import (
    atomic_write_text,
    recover_dir,
    retry_os,
    staged_dir,
    swap_in,
)
from adversarial_wiki.locking import LOCK_FILENAME, read_lock_info, topic_lock
from adversarial_wiki.reporting import CancelToken, NullReporter
from adversarial_wiki.research import run_research

ARTICLE = "## Overview\nBody.\n\n## Summary\nOne. Two."
SRC = Path(__file__).resolve().parents[1] / "src"


class WarningRecorder(NullReporter):
    def __init__(self) -> None:
        self.warnings: list[str] = []

    def warning(self, message, *, side=None):
        self.warnings.append(message)


def _compile_responses(concepts: list[str]) -> list[str]:
    """LLM responses for one compile_wiki run with the given concepts."""
    return [json.dumps(concepts)] + [ARTICLE] * len(concepts) + ["[]"]


def _snapshot(directory: Path) -> dict[str, bytes]:
    return {
        str(p.relative_to(directory)): p.read_bytes()
        for p in sorted(directory.rglob("*")) if p.is_file()
    }


@pytest.fixture
def compiled(tmp_path):
    """A topic whose pro wiki has been compiled once (concepts Alpha, Beta)."""
    with patch("adversarial_wiki.llm.call", side_effect=_compile_responses(["Alpha", "Beta"])):
        compile_wiki("t", "pro", [("a.txt", "text")], tmp_path, reporter=NullReporter())
    wiki = tmp_path / "wiki" / "pro"
    assert sorted(p.name for p in wiki.iterdir()) == ["alpha.md", "beta.md", "index.md", "log.md"]
    return tmp_path, _snapshot(wiki)


def _assert_clean_siblings(topic_dir: Path) -> None:
    names = sorted(p.name for p in (topic_dir / "wiki").iterdir())
    assert not [n for n in names if n.endswith((".staging", ".previous"))], names


# ---------------------------------------------------------------------------
# Atomic compile
# ---------------------------------------------------------------------------

def test_recompile_removes_stale_pages(compiled):
    topic_dir, _ = compiled
    with patch("adversarial_wiki.llm.call", side_effect=_compile_responses(["Alpha"])):
        compile_wiki("t", "pro", [("a.txt", "text")], topic_dir, reporter=NullReporter())
    wiki = topic_dir / "wiki" / "pro"
    assert sorted(p.name for p in wiki.iterdir()) == ["alpha.md", "index.md", "log.md"]
    _assert_clean_siblings(topic_dir)


@pytest.mark.parametrize("fail_at", [1, 2, 3, 4])
def test_llm_failure_mid_compile_keeps_previous_wiki(compiled, fail_at):
    topic_dir, before = compiled
    responses: list[object] = _compile_responses(["Gamma", "Delta", "Epsilon"])
    responses[fail_at] = LLMError("The OpenRouter request failed (HTTP 500).")
    with patch("adversarial_wiki.llm.call", side_effect=responses), pytest.raises(LLMError):
        compile_wiki("t", "pro", [("a.txt", "new")], topic_dir, reporter=NullReporter())
    assert _snapshot(topic_dir / "wiki" / "pro") == before
    _assert_clean_siblings(topic_dir)


@pytest.mark.parametrize("cancel_after", [0, 1, 2, 3])
def test_cancel_mid_compile_keeps_previous_wiki(compiled, cancel_after):
    topic_dir, before = compiled
    token = CancelToken()
    responses = iter(_compile_responses(["Gamma", "Delta", "Epsilon"]))
    calls = 0

    def fake_call(*args, **kwargs):
        nonlocal calls
        calls += 1
        if calls > cancel_after:
            token.cancel()
        return next(responses)

    if cancel_after == 0:
        token.cancel()
    with patch("adversarial_wiki.llm.call", side_effect=fake_call), pytest.raises(Cancelled):
        compile_wiki("t", "pro", [("a.txt", "new")], topic_dir, reporter=NullReporter(), cancel=token)
    assert _snapshot(topic_dir / "wiki" / "pro") == before
    _assert_clean_siblings(topic_dir)


def test_first_compile_failure_leaves_no_wiki_side(tmp_path):
    with patch("adversarial_wiki.llm.call", side_effect=LLMError("down")), pytest.raises(LLMError):
        compile_wiki("t", "pro", [("a.txt", "x")], tmp_path, reporter=NullReporter())
    assert not (tmp_path / "wiki" / "pro").exists()
    _assert_clean_siblings(tmp_path)


def test_leftover_staging_from_crash_is_discarded(compiled):
    topic_dir, _ = compiled
    leftover = topic_dir / "wiki" / "pro.staging"
    leftover.mkdir()
    (leftover / "half-written.md").write_text("partial", encoding="utf-8")
    with patch("adversarial_wiki.llm.call", side_effect=_compile_responses(["Alpha"])):
        compile_wiki("t", "pro", [("a.txt", "text")], topic_dir, reporter=NullReporter())
    assert not (topic_dir / "wiki" / "pro" / "half-written.md").exists()
    _assert_clean_siblings(topic_dir)


def test_interrupted_swap_is_recovered(tmp_path):
    target = tmp_path / "wiki" / "pro"
    previous = tmp_path / "wiki" / "pro.previous"
    previous.mkdir(parents=True)
    (previous / "index.md").write_text("old", encoding="utf-8")

    recover_dir(target)

    assert (target / "index.md").read_text(encoding="utf-8") == "old"
    assert not previous.exists()


def test_leftover_previous_next_to_live_dir_is_deleted(tmp_path):
    target = tmp_path / "pro"
    target.mkdir()
    (tmp_path / "pro.previous").mkdir()
    recover_dir(target)
    assert target.exists() and not (tmp_path / "pro.previous").exists()


def test_staged_dir_on_keyboard_interrupt_keeps_target(tmp_path):
    target = tmp_path / "pro"
    target.mkdir()
    (target / "a.md").write_text("old", encoding="utf-8")
    with pytest.raises(KeyboardInterrupt), staged_dir(target) as staging:
        (staging / "a.md").write_text("new", encoding="utf-8")
        raise KeyboardInterrupt
    assert (target / "a.md").read_text(encoding="utf-8") == "old"
    assert not (tmp_path / "pro.staging").exists()


@patch("adversarial_wiki.research._fetch_sources")
@patch("adversarial_wiki.research._search")
def test_auto_compile_failure_writing_sources_json_keeps_previous(mock_search, mock_fetch, compiled):
    topic_dir, before = compiled
    mock_search.return_value = [{"url": "https://e.com", "title": "E", "snippet": "s"}]
    mock_fetch.return_value = (
        [("e.txt", "content")],
        [{"url": "https://e.com", "title": "E", "retrieved": "2026-01-01", "used_in": []}],
    )
    responses = ['["q1"]'] + _compile_responses(["Gamma"])
    with patch("adversarial_wiki.llm.call", side_effect=responses), \
         patch("adversarial_wiki.research._write_sources_json", side_effect=OSError("disk full")), \
         pytest.raises(OSError):
        run_research("t", None, None, topic_dir, reporter=NullReporter())
    assert _snapshot(topic_dir / "wiki" / "pro") == before
    _assert_clean_siblings(topic_dir)


@patch("adversarial_wiki.research._fetch_sources")
@patch("adversarial_wiki.research._search")
def test_auto_compile_writes_sources_json_into_swapped_wiki(mock_search, mock_fetch, tmp_path):
    mock_search.return_value = [{"url": "https://e.com", "title": "E", "snippet": "s"}]
    mock_fetch.return_value = (
        [("e.txt", "content")],
        [{"url": "https://e.com", "title": "E", "retrieved": "2026-01-01", "used_in": []}],
    )
    body = ARTICLE + "\nSee https://e.com"
    side = ['["q1"]', '["Gamma"]', body, "[]"]
    with patch("adversarial_wiki.llm.call", side_effect=side + side):
        run_research("t", None, None, tmp_path, reporter=NullReporter())
    for s in ("pro", "con"):
        data = json.loads((tmp_path / "wiki" / s / "sources.json").read_text(encoding="utf-8"))
        assert data["sources"][0]["used_in"] == ["gamma.md"]
    _assert_clean_siblings(tmp_path)


# ---------------------------------------------------------------------------
# Retrying renames (Windows sharing violations)
# ---------------------------------------------------------------------------

def test_retry_os_retries_permission_errors_then_succeeds():
    attempts = []
    sleeps = []

    def flaky():
        attempts.append(1)
        if len(attempts) < 3:
            raise PermissionError(errno.EACCES, "in use")
        return "ok"

    assert retry_os(flaky, delays=(0.1, 0.2, 0.4), sleep=sleeps.append) == "ok"
    assert len(attempts) == 3
    assert sleeps == [0.1, 0.2]


def test_retry_os_gives_up_after_the_last_delay():
    def always():
        raise PermissionError(errno.EACCES, "in use")

    sleeps = []
    with pytest.raises(PermissionError):
        retry_os(always, delays=(0.1, 0.2), sleep=sleeps.append)
    assert sleeps == [0.1, 0.2]


def test_retry_os_does_not_retry_missing_paths():
    sleeps = []
    with pytest.raises(FileNotFoundError):
        retry_os(lambda: os.replace("does-not-exist", "x"), delays=(0.1,), sleep=sleeps.append)
    assert sleeps == []


def test_swap_failure_restores_previous_and_keeps_new_build(tmp_path, monkeypatch):
    target = tmp_path / "pro"
    staging = tmp_path / "pro.staging"
    target.mkdir()
    (target / "a.md").write_text("old", encoding="utf-8")
    staging.mkdir()
    (staging / "a.md").write_text("new", encoding="utf-8")
    monkeypatch.setattr(fsops, "RETRY_DELAYS", (0.0, 0.0))

    real_replace = os.replace

    def blocked(src, dst):
        if Path(src) == staging:
            raise PermissionError(errno.EACCES, "Access is denied", str(src))
        return real_replace(src, dst)

    monkeypatch.setattr(fsops.os, "replace", blocked)
    with pytest.raises(WikiSwapError) as info:
        swap_in(staging, target)

    assert (target / "a.md").read_text(encoding="utf-8") == "old"
    assert (staging / "a.md").read_text(encoding="utf-8") == "new"
    assert str(staging) in str(info.value)
    assert "Close" in str(info.value)


def _block_removal_of(path: Path, monkeypatch) -> None:
    """Make deleting anything under ``path`` fail as a held-open file does on Windows."""
    monkeypatch.setattr(fsops, "RETRY_DELAYS", ())
    real_rmtree = fsops.shutil.rmtree

    def blocked(p, *args, **kwargs):
        if Path(p) == path:
            raise PermissionError(errno.EACCES, "Access is denied", str(path / "a.md"))
        return real_rmtree(p, *args, **kwargs)

    monkeypatch.setattr(fsops.shutil, "rmtree", blocked)


def test_staged_dir_reports_a_held_leftover_staging_dir_as_a_swap_error(tmp_path, monkeypatch):
    target = tmp_path / "pro"
    target.mkdir()
    (target / "a.md").write_text("old", encoding="utf-8")
    leftover = tmp_path / "pro.staging"
    leftover.mkdir()
    (leftover / "a.md").write_text("half", encoding="utf-8")
    _block_removal_of(leftover, monkeypatch)

    with pytest.raises(WikiSwapError) as info, staged_dir(target):
        pytest.fail("the block must not run")  # pragma: no cover
    assert "Close it and compile again" in str(info.value)
    assert (target / "a.md").read_text(encoding="utf-8") == "old"


def test_swap_in_reports_a_held_leftover_previous_dir_as_a_swap_error(tmp_path, monkeypatch):
    target = tmp_path / "pro"
    target.mkdir()
    (target / "a.md").write_text("old", encoding="utf-8")
    previous = tmp_path / "pro.previous"
    previous.mkdir()
    staging = tmp_path / "pro.staging"
    staging.mkdir()
    (staging / "a.md").write_text("new", encoding="utf-8")
    _block_removal_of(previous, monkeypatch)

    with pytest.raises(WikiSwapError) as info:
        swap_in(staging, target)
    assert str(staging) in str(info.value)
    assert (target / "a.md").read_text(encoding="utf-8") == "old"
    assert (staging / "a.md").read_text(encoding="utf-8") == "new"


def test_swap_retries_a_transient_sharing_violation(tmp_path, monkeypatch):
    target = tmp_path / "pro"
    staging = tmp_path / "pro.staging"
    target.mkdir()
    staging.mkdir()
    (staging / "a.md").write_text("new", encoding="utf-8")
    monkeypatch.setattr(fsops, "RETRY_DELAYS", (0.0, 0.0, 0.0))
    real_replace = os.replace
    failures = {"n": 2}

    def flaky(src, dst):
        if failures["n"]:
            failures["n"] -= 1
            err = PermissionError(errno.EACCES, "sharing violation")
            err.winerror = 32  # type: ignore[attr-defined]
            raise err
        return real_replace(src, dst)

    monkeypatch.setattr(fsops.os, "replace", flaky)
    swap_in(staging, target)
    assert (target / "a.md").read_text(encoding="utf-8") == "new"
    assert not staging.exists()


def test_compile_swaps_in_after_a_briefly_held_file_is_closed(compiled):
    """Real open handle inside the live wiki, released while the swap retries.

    On Windows the handle blocks renaming wiki/pro until it is closed, which
    exercises the retry path for real; elsewhere the rename succeeds at once.
    """
    topic_dir, _ = compiled
    held = (topic_dir / "wiki" / "pro" / "alpha.md").open("rb")
    timer = threading.Timer(0.3, held.close)
    timer.start()
    try:
        with patch("adversarial_wiki.llm.call", side_effect=_compile_responses(["Zeta"])):
            compile_wiki("t", "pro", [("a.txt", "text")], topic_dir, reporter=NullReporter())
    finally:
        timer.join()
        held.close()
    names = sorted(p.name for p in (topic_dir / "wiki" / "pro").iterdir())
    assert names == ["index.md", "log.md", "zeta.md"]
    _assert_clean_siblings(topic_dir)


@pytest.mark.skipif(sys.platform != "win32", reason="open handles block renames only on Windows")
def test_windows_file_held_open_fails_with_clear_error_and_keeps_wiki(compiled, monkeypatch):
    topic_dir, before = compiled
    monkeypatch.setattr(fsops, "RETRY_DELAYS", (0.05, 0.05))
    with (
        (topic_dir / "wiki" / "pro" / "alpha.md").open("rb"),
        patch("adversarial_wiki.llm.call", side_effect=_compile_responses(["Zeta"])),
        pytest.raises(WikiSwapError) as info,
    ):
        compile_wiki("t", "pro", [("a.txt", "text")], topic_dir, reporter=NullReporter())
    assert "open in another program" in str(info.value)
    assert _snapshot(topic_dir / "wiki" / "pro") == before
    # The new build is kept for inspection and discarded by the next compile.
    assert (topic_dir / "wiki" / "pro.staging" / "zeta.md").exists()
    with patch("adversarial_wiki.llm.call", side_effect=_compile_responses(["Zeta"])):
        compile_wiki("t", "pro", [("a.txt", "text")], topic_dir, reporter=NullReporter())
    _assert_clean_siblings(topic_dir)


def test_atomic_write_text_replaces_whole_file(tmp_path):
    path = tmp_path / "state.json"
    atomic_write_text(path, "one")
    atomic_write_text(path, "two\nlines\n")
    assert path.read_bytes() == b"two\nlines\n"  # no newline translation
    assert [p.name for p in tmp_path.iterdir()] == ["state.json"]


def test_atomic_write_text_failure_keeps_old_file(tmp_path, monkeypatch):
    path = tmp_path / "state.json"
    atomic_write_text(path, "old")
    monkeypatch.setattr(fsops, "RETRY_DELAYS", ())
    monkeypatch.setattr(fsops.os, "replace", lambda *a: (_ for _ in ()).throw(PermissionError("x")))
    with pytest.raises(PermissionError):
        atomic_write_text(path, "new")
    assert path.read_text(encoding="utf-8") == "old"
    assert [p.name for p in tmp_path.iterdir()] == ["state.json"]


# ---------------------------------------------------------------------------
# Per-topic lock
# ---------------------------------------------------------------------------

_HOLDER = """
import os, sys, time
sys.path.insert(0, sys.argv[1])
from pathlib import Path
from adversarial_wiki.locking import topic_lock
with topic_lock(Path(sys.argv[2])):
    print("ready", os.getpid(), flush=True)
    sys.stdin.readline()
"""


def _spawn_holder(topic_dir: Path) -> tuple[subprocess.Popen, int]:
    """Start a process that holds the topic lock; return it and the lock holder's PID.

    The holder reports its own PID because ``proc.pid`` can differ from it: on
    Windows a venv's ``python.exe`` is a launcher that runs the real
    interpreter as a child process, and the lock records the interpreter.
    """
    proc = subprocess.Popen(
        [sys.executable, "-c", _HOLDER, str(SRC), str(topic_dir)],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
    )
    assert proc.stdout is not None
    tag, pid = proc.stdout.readline().split()
    assert tag == "ready"
    return proc, int(pid)


def test_lock_held_by_another_process_fails_fast_naming_the_holder(tmp_path):
    proc, holder_pid = _spawn_holder(tmp_path)
    try:
        start = time.monotonic()
        with pytest.raises(TopicLocked) as info, topic_lock(tmp_path):
            pass
        assert time.monotonic() - start < 1.0
        message = str(info.value)
        assert f"pid {holder_pid}" in message
        assert "already being compiled" in message
        assert str(tmp_path / LOCK_FILENAME) in message and "delete" in message
    finally:
        assert proc.stdin is not None
        proc.stdin.write("\n")
        proc.stdin.flush()
        proc.wait(timeout=10)
    # Released cleanly: the next holder gets it without a stale warning.
    rec = WarningRecorder()
    with topic_lock(tmp_path, reporter=rec):
        pass
    assert rec.warnings == []


def test_lock_of_a_killed_process_is_taken_over_with_a_warning(tmp_path):
    proc, pid = _spawn_holder(tmp_path)
    proc.kill()
    proc.wait(timeout=10)

    # Windows may release a dead process's locks a moment after it exits.
    deadline = time.monotonic() + 10
    while True:
        rec = WarningRecorder()
        try:
            with topic_lock(tmp_path, reporter=rec):
                info = read_lock_info(tmp_path / LOCK_FILENAME)
                assert info is not None and info["pid"] == os.getpid()
            break
        except TopicLocked:
            if time.monotonic() > deadline:
                raise
            time.sleep(0.1)
    assert len(rec.warnings) == 1
    assert "stale lock" in rec.warnings[0] and f"pid {pid}" in rec.warnings[0]


def test_stale_lock_file_without_os_lock_is_taken_over(tmp_path):
    (tmp_path / LOCK_FILENAME).write_text(
        json.dumps({"pid": 999999, "host": "elsewhere", "started": "2026-01-01 00:00:00 UTC"}),
        encoding="utf-8",
    )
    rec = WarningRecorder()
    with topic_lock(tmp_path, reporter=rec):
        pass
    assert "pid 999999" in rec.warnings[0]
    assert (tmp_path / LOCK_FILENAME).read_bytes() == b""


def test_lock_is_reentrant_in_one_thread_but_not_across_threads(tmp_path):
    errors: list[BaseException] = []

    def other_thread():
        try:
            with topic_lock(tmp_path):
                pass
        except BaseException as exc:  # noqa: BLE001 - recorded for the assertion
            errors.append(exc)

    with topic_lock(tmp_path):
        with topic_lock(tmp_path):
            t = threading.Thread(target=other_thread)
            t.start()
            t.join()
        # Still held after the inner block exits.
        t = threading.Thread(target=other_thread)
        t.start()
        t.join()
    assert len(errors) == 2 and all(isinstance(e, TopicLocked) for e in errors)
    with topic_lock(tmp_path):
        pass


def test_lock_file_is_empty_after_release(tmp_path):
    with topic_lock(tmp_path, purpose="compile"):
        info = read_lock_info(tmp_path / LOCK_FILENAME)
        assert info is not None and info["purpose"] == "compile"
        assert {"pid", "host", "started"} <= info.keys()
    assert (tmp_path / LOCK_FILENAME).read_bytes() == b""


def test_second_concurrent_cli_compile_fails_fast(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("ADVERSARIAL_WIKI_TOPICS_DIR", raising=False)
    topic_dir = tmp_path / "topics" / "t"
    (topic_dir / "raw" / "pro").mkdir(parents=True)
    (topic_dir / "raw" / "pro" / "a.txt").write_text("text", encoding="utf-8")
    proc, holder_pid = _spawn_holder(topic_dir)
    try:
        with patch("adversarial_wiki.llm.call") as mock_llm:
            result = CliRunner().invoke(cli, ["compile", "--topic", "t", "--manual"])
        mock_llm.assert_not_called()
    finally:
        assert proc.stdin is not None
        proc.stdin.write("\n")
        proc.stdin.flush()
        proc.wait(timeout=10)
    assert result.exit_code == 1
    assert "Error: Topic 't' is already being compiled" in result.output
    assert f"pid {holder_pid}" in result.output


def test_library_compile_refuses_while_another_thread_compiles(tmp_path):
    started = threading.Event()
    release = threading.Event()

    def holder():
        with topic_lock(tmp_path):
            started.set()
            release.wait(10)

    t = threading.Thread(target=holder)
    t.start()
    started.wait(10)
    try:
        with patch("adversarial_wiki.llm.call") as mock_llm, pytest.raises(TopicLocked):
            compile_wiki("t", "pro", [("a.txt", "x")], tmp_path, reporter=NullReporter())
        mock_llm.assert_not_called()
        with patch("adversarial_wiki.llm.call") as mock_llm, pytest.raises(TopicLocked):
            run_research("t", None, None, tmp_path, reporter=NullReporter())
        mock_llm.assert_not_called()
    finally:
        release.set()
        t.join()
