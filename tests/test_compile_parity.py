"""The desktop app's compile (helper ``compile.start``) writes what the CLI writes.

Both run against the same fakes (``tests/sidecar_fakes.py``: canned model
output, canned search results, no network), one through
``adversarial-wiki compile`` in a subprocess and one through the helper over
its pipes. The topic folders they leave behind must have the same files, and
the same content once timestamps and the fake search URLs (which use
Python's per-process string hash) are normalized.
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
from pathlib import Path

import pytest

from tests.test_server import TIMEOUT, Sidecar, _configure

TESTS = Path(__file__).resolve().parent
KEY = "sk-or-v1-test-key-0123456789"

# Runs the real CLI with the same fakes the helper contract tests use.
CLI = (
    "import sys\n"
    f"sys.path.insert(0, {str(TESTS)!r})\n"
    "import sidecar_fakes\n"
    "sidecar_fakes.install()\n"
    "from adversarial_wiki.cli import cli\n"
    "cli(prog_name='adversarial-wiki')\n"
)

SOURCES = {
    "pro": {"pro.md": "Remote work raises productivity.", "links.url": "# reading\nhttps://example.test/a\n"},
    "con": {"con-notes.txt": "Remote work erodes collaboration."},
}

_VOLATILE = [
    (re.compile(r"\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?"), "<time>"),
    (re.compile(r"\d{4}-\d{2}-\d{2}"), "<date>"),
    (re.compile(r"https://example\.test/\d+"), "https://example.test/<n>"),
    (re.compile(r"example\.test-\d+"), "example.test-<n>"),
]


def _snapshot(topic_dir: Path) -> dict[str, str]:
    """Relative path -> normalized text for every file under the topic, lock file aside."""
    files: dict[str, str] = {}
    for path in sorted(topic_dir.rglob("*")):
        if path.is_dir() or path.name == ".compile.lock":
            continue
        text = path.read_text(encoding="utf-8")
        for pattern, replacement in _VOLATILE:
            text = pattern.sub(replacement, text)
        files[path.relative_to(topic_dir).as_posix()] = text
    return files


def _dirs(topic_dir: Path) -> list[str]:
    return sorted(p.relative_to(topic_dir).as_posix() for p in topic_dir.rglob("*") if p.is_dir())


def _cli_compile(tmp_path: Path, topic: str, mode: str) -> Path:
    topics_dir = tmp_path / "cli-topics"
    if mode == "manual":
        for side, files in SOURCES.items():
            raw = topics_dir / topic / "raw" / side
            raw.mkdir(parents=True)
            for name, content in files.items():
                (raw / name).write_text(content, encoding="utf-8")
    env = {k: v for k, v in os.environ.items() if not k.startswith("ADVERSARIAL_WIKI_")}
    env["OPENROUTER_API_KEY"] = KEY
    completed = subprocess.run(
        [sys.executable, "-I", "-X", "utf8", "-c", CLI, "compile", "--topic", topic, f"--{mode}",
         "--topics-dir", str(topics_dir)],
        cwd=tmp_path, env=env, capture_output=True, text=True, timeout=TIMEOUT * 2,
    )
    assert completed.returncode == 0, completed.stdout + completed.stderr
    return topics_dir / topic


def _app_compile(tmp_path: Path, topic: str, mode: str) -> tuple[Path, list[dict]]:
    topics_dir = tmp_path / "app-topics"
    sc = Sidecar(tmp_path)
    try:
        _configure(sc, topics_dir, key=KEY)
        sc.result("topics.create", {"topic": topic, "mode": mode})
        if mode == "manual":
            for side, files in SOURCES.items():
                for name, content in files.items():
                    sc.result("sources.add", {"topic": topic, "side": side, "filename": name, "content": content})
        job = sc.send("compile.start", {"topic": topic, "mode": mode})
        response = sc.wait(job, timeout=TIMEOUT * 2)
        assert response["result"]["sides"] == {"pro": "compiled", "con": "compiled"}, response
        events = sc.events[job]
    finally:
        assert sc.close() == 0
    return topics_dir / topic, events


@pytest.mark.parametrize("mode", ["manual", "auto"])
def test_app_compile_writes_the_same_topic_layout_as_the_cli(tmp_path, mode):
    cli_dir = _cli_compile(tmp_path, "remote-work", mode)
    app_dir, _ = _app_compile(tmp_path, "remote-work", mode)

    assert _dirs(app_dir) == _dirs(cli_dir)
    cli_files, app_files = _snapshot(cli_dir), _snapshot(app_dir)
    assert sorted(app_files) == sorted(cli_files)
    assert app_files == cli_files
    if mode == "manual":
        assert "raw/pro/links.url" in app_files and not any(p.startswith("wiki/pro/sources") for p in app_files)
    else:
        assert not any(p.startswith("raw") for p in app_files)
        assert {"wiki/pro/sources.json", "wiki/con/sources.json"} <= set(app_files)


@pytest.mark.parametrize("mode", ["manual", "auto"])
def test_each_side_reports_done_after_its_wiki_is_swapped_in(tmp_path, mode):
    app_dir, events = _app_compile(tmp_path, "t", mode)
    stages = [(e["data"]["name"], e["data"]["side"]) for e in events if e["event"] == "stage"]
    assert [s for s in stages if s[0] == "done"] == [("done", "pro"), ("done", "con")]
    # "done" for pro comes before anything happens on the con side.
    first_con = next(i for i, (_, side) in enumerate(stages) if side == "con")
    assert stages.index(("done", "pro")) < first_con
    assert (app_dir / "wiki" / "pro" / "index.md").is_file()
