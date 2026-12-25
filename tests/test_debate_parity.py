"""The desktop app's debate (helper ``debate.start`` / ``debate.answer``) writes what the CLI writes.

Both run against the same fakes (``tests/sidecar_fakes.py``: canned model
output, no network) over the same compiled wiki. The CLI runs
``adversarial-wiki debate`` in one subprocess and answers the clarifying
questions on stdin, then types ``stop``. The app path starts the debate in
one helper process and answers each round in a new one, as after an app
restart. ``output.md`` must be byte for byte the same (once the date is
normalized, should the runs straddle midnight), and so must ``state.json``
apart from its timestamps.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

from tests.test_server import TIMEOUT, Sidecar, _configure, _manual_topic

TESTS = Path(__file__).resolve().parent
KEY = "sk-or-v1-test-key-0123456789"
TOPIC = "remote-work"
QUESTION = "Should our team go fully remote?"
SLUG = "should-our-team-go-fully-remote"
ANSWERS = ["Our horizon is five years.", "Budget is tight; we span three time zones."]

CLI = (
    "import sys\n"
    f"sys.path.insert(0, {str(TESTS)!r})\n"
    "import sidecar_fakes\n"
    "sidecar_fakes.install()\n"
    "from adversarial_wiki.cli import cli\n"
    "cli(prog_name='adversarial-wiki')\n"
)

# On Windows both the app and the CLI write CRLF line endings, so allow a \r
# before the end of the line.
_DATE = re.compile(rb"^\*Generated: \d{4}-\d{2}-\d{2}\*(?=\r?$)", re.MULTILINE)


def _undated(data: bytes) -> bytes:
    return _DATE.sub(b"*Generated: <date>*", data)


def _stable_state(path: Path) -> dict:
    state = json.loads(path.read_text(encoding="utf-8"))
    return {k: v for k, v in state.items() if k not in ("created", "updated")}


def _compiled_topic(tmp_path: Path) -> Path:
    """A compiled manual topic, made through the helper, in ``app-topics``."""
    topics_dir = tmp_path / "app-topics"
    sc = Sidecar(tmp_path)
    try:
        _configure(sc, topics_dir, key=KEY)
        _manual_topic(sc, TOPIC)
        response = sc.wait(sc.send("compile.start", {"topic": TOPIC, "mode": "manual"}), timeout=TIMEOUT * 2)
        assert response["result"]["sides"] == {"pro": "compiled", "con": "compiled"}, response
    finally:
        assert sc.close() == 0
    return topics_dir


def _app_step(tmp_path: Path, topics_dir: Path, method: str, params: dict) -> dict:
    """One debate step in a fresh helper process, as after an app restart."""
    sc = Sidecar(tmp_path)
    try:
        _configure(sc, topics_dir, key=KEY)
        response = sc.wait(sc.send(method, params), timeout=TIMEOUT * 2)
        assert "result" in response, response
        return response["result"]["debate"]
    finally:
        assert sc.close() == 0


def _cli_debate(tmp_path: Path, topics_dir: Path, answers: list[str]) -> subprocess.CompletedProcess:
    env = {k: v for k, v in os.environ.items() if not k.startswith("ADVERSARIAL_WIKI_")}
    env["OPENROUTER_API_KEY"] = KEY
    return subprocess.run(
        [sys.executable, "-I", "-X", "utf8", "-c", CLI, "debate", "--topic", TOPIC, "--question", QUESTION,
         "--topics-dir", str(topics_dir)],
        cwd=tmp_path, env=env, input="\n".join([*answers, "stop", ""]), capture_output=True, text=True,
        timeout=TIMEOUT * 2,
    )


def test_app_debate_with_rounds_across_restarts_writes_the_same_files_as_the_cli(tmp_path):
    app_topics = _compiled_topic(tmp_path)
    cli_topics = tmp_path / "cli-topics"
    shutil.copytree(app_topics / TOPIC / "wiki", cli_topics / TOPIC / "wiki")

    debate = _app_step(tmp_path, app_topics, "debate.start", {"topic": TOPIC, "question": QUESTION})
    assert debate["debate_id"] == SLUG
    for answer in ANSWERS:
        debate = _app_step(tmp_path, app_topics, "debate.answer", {"topic": TOPIC, "debate_id": SLUG, "answer": answer})
    assert [r["round"] for r in debate["rounds"]] == [2, 3]

    completed = _cli_debate(tmp_path, cli_topics, ANSWERS)
    assert completed.returncode == 0, completed.stdout + completed.stderr

    app_dir = app_topics / TOPIC / "debates" / SLUG
    cli_dir = cli_topics / TOPIC / "debates" / SLUG
    assert sorted(p.name for p in app_dir.iterdir()) == sorted(p.name for p in cli_dir.iterdir())
    app_output, cli_output = (app_dir / "output.md").read_bytes(), (cli_dir / "output.md").read_bytes()
    assert _DATE.search(app_output) and _DATE.search(cli_output)
    assert _undated(app_output) == _undated(cli_output)
    assert _stable_state(app_dir / "state.json") == _stable_state(cli_dir / "state.json")


def test_a_cli_debate_resumes_in_the_app_and_writes_what_the_cli_would_have(tmp_path):
    """The owner starts in the terminal, stops, and carries on in the app."""
    app_topics = _compiled_topic(tmp_path)
    cli_topics = tmp_path / "cli-topics"
    shutil.copytree(app_topics / TOPIC / "wiki", cli_topics / TOPIC / "wiki")
    both_topics = tmp_path / "both-topics"
    shutil.copytree(app_topics / TOPIC / "wiki", both_topics / TOPIC / "wiki")

    assert _cli_debate(tmp_path, cli_topics, ANSWERS).returncode == 0
    assert _cli_debate(tmp_path, both_topics, ANSWERS[:1]).returncode == 0
    resumed = _app_step(tmp_path, both_topics, "debate.answer", {"topic": TOPIC, "debate_id": SLUG, "answer": ANSWERS[1]})
    assert resumed["next_round"] == 4

    cli_dir = cli_topics / TOPIC / "debates" / SLUG
    both_dir = both_topics / TOPIC / "debates" / SLUG
    assert _undated((both_dir / "output.md").read_bytes()) == _undated((cli_dir / "output.md").read_bytes())
    assert _stable_state(both_dir / "state.json") == _stable_state(cli_dir / "state.json")
