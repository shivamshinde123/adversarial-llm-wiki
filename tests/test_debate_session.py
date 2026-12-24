"""Tests for the resumable debate session API (issue 23).

Every LLM call is mocked; nothing reaches the network. The golden fixture
was captured from the code before this issue, so the comparisons below
show that ``output.md``, the console output and every prompt are unchanged.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import threading
from datetime import date
from pathlib import Path
from unittest.mock import patch

import pytest
from click.testing import CliRunner

from adversarial_wiki import debate
from adversarial_wiki.cli import cli
from adversarial_wiki.debate import (
    _MAX_ROUNDS,
    STATE_FILENAME,
    _round_lock,
    answer_round,
    load_debate,
    run_debate,
    start_debate,
)
from adversarial_wiki.errors import (
    Cancelled,
    DebateNotFound,
    DebateStateError,
    LLMError,
)
from adversarial_wiki.reporting import CancelToken, NullReporter

FIXTURE = Path(__file__).parent / "fixtures" / "debate_golden.json"
SRC = Path(__file__).resolve().parents[1] / "src"

QUESTION = "Is alpha better than beta?"
SLUG = "is-alpha-better-than-beta"
INDEX = "## [[alpha]]\nAbout alpha.\n## [[beta]]\nAbout beta."
DEBATE_RESPONSES = [
    '["alpha"]', '["beta", "missing"]',
    "Pro argues with [[alpha]].\n\nSecond paragraph.",
    "Con argues with [[beta]].",
    (
        "### Wiki A assumes:\nX\n\n### Wiki B assumes:\nY\n\n"
        "## Before You Decide, Answer These\n1. Q1\n2. Q2\n3. Q3"
    ),
]
FOLLOWUPS = [
    "### New Questions Based On Your Answers\n1. A1\n2. A2\n3. A3",
    "### New Questions Based On Your Answers\n1. B1\n2. B2\n3. B3",
]
ANSWERS = ["First answer.", "Second answer."]


def _golden() -> dict:
    data = json.loads(FIXTURE.read_text(encoding="utf-8"))
    today = str(date.today())
    data["stdout"] = data["stdout"].replace("{TODAY}", today)
    data["output_md"] = data["output_md"].replace("{TODAY}", today)
    return data


def _golden_bytes(text: str) -> bytes:
    # The old code wrote output.md in text mode, so on Windows it had CRLF.
    return text.replace("\n", os.linesep).encode("utf-8")


def _make_topic(root: Path) -> Path:
    topic_dir = root / "topics" / "t"
    for side in ("pro", "con"):
        wiki = topic_dir / "wiki" / side
        wiki.mkdir(parents=True)
        (wiki / "index.md").write_text(INDEX, encoding="utf-8")
        (wiki / "alpha.md").write_text(f"# Alpha {side}\n\nAlpha body.", encoding="utf-8")
        (wiki / "beta.md").write_text(f"# Beta {side}\n\nBeta body.", encoding="utf-8")
    return topic_dir


@pytest.fixture
def in_tmp(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("ADVERSARIAL_WIKI_TOPICS_DIR", raising=False)
    return tmp_path


@pytest.fixture
def topic_dir(in_tmp):
    return _make_topic(in_tmp)


def _start(topic_dir: Path, question: str = QUESTION):
    with patch("adversarial_wiki.llm.call", side_effect=list(DEBATE_RESPONSES)):
        return start_debate("t", question, topic_dir, reporter=NullReporter())


def _files(debate_dir: Path) -> dict[str, bytes]:
    """Content of output.md and state.json (the empty lock file is ignored)."""
    return {
        p.name: p.read_bytes()
        for p in debate_dir.iterdir()
        if p.is_file() and not p.name.startswith(".")
    }


# ---------------------------------------------------------------------------
# Byte-identical output and unchanged CLI behaviour
# ---------------------------------------------------------------------------

def test_cli_debate_output_console_and_prompts_match_golden(topic_dir):
    golden = _golden()
    with patch("adversarial_wiki.llm.call", side_effect=DEBATE_RESPONSES + FOLLOWUPS) as mock_llm:
        result = CliRunner().invoke(
            cli, ["debate", "--topic", "t", "--question", QUESTION],
            input="\n".join(ANSWERS) + "\nstop\n",
        )
    assert result.exit_code == 0, result.output
    output_path = Path("topics") / "t" / "debates" / SLUG / "output.md"
    assert output_path.read_bytes() == _golden_bytes(golden["output_md"])
    assert result.output == golden["stdout"].replace("{OUTPUT_PATH}", str(output_path))
    assert [[c.args[0], c.args[1]] for c in mock_llm.call_args_list] == golden["prompts"]
    # The CLI debate is resumable: the state matches what was printed.
    state = json.loads((output_path.parent / STATE_FILENAME).read_text(encoding="utf-8"))
    assert [r["answer"] for r in state["rounds"]] == ANSWERS
    assert state["pending_append"] is None


def test_session_api_across_restarts_matches_golden(topic_dir):
    """start_debate, then each answer_round from a freshly loaded state."""
    golden = _golden()
    with patch("adversarial_wiki.llm.call", side_effect=DEBATE_RESPONSES + FOLLOWUPS) as mock_llm:
        session = start_debate("t", QUESTION, topic_dir, reporter=NullReporter())
        for answer in ANSWERS:
            session = answer_round("t", session.debate_id, answer, topic_dir, reporter=NullReporter())
    assert session.output_path.read_bytes() == _golden_bytes(golden["output_md"])
    assert [[c.args[0], c.args[1]] for c in mock_llm.call_args_list] == golden["prompts"]
    assert session.latest_questions == FOLLOWUPS[-1]
    assert session.next_round == 4


def test_start_debate_emits_the_cli_events_and_returns_the_questions(topic_dir):
    session = _start(topic_dir)
    assert session.debate_id == SLUG
    assert session.output_path == topic_dir / "debates" / SLUG / "output.md"
    assert session.latest_questions == DEBATE_RESPONSES[-1]
    assert session.status == "open" and session.rounds_remaining == _MAX_ROUNDS
    assert [s for s, _ in session.pro_articles] == ["alpha"]
    assert [s for s, _ in session.con_articles] == ["beta"]


# ---------------------------------------------------------------------------
# Re-asking never overwrites
# ---------------------------------------------------------------------------

def test_asking_the_same_question_again_keeps_the_earlier_debate(topic_dir):
    first = _start(topic_dir)
    with patch("adversarial_wiki.llm.call", side_effect=[FOLLOWUPS[0]]):
        answer_round("t", first.debate_id, "an answer", topic_dir, reporter=NullReporter())
    before = _files(first.debate_dir)

    second = _start(topic_dir)
    third = _start(topic_dir)

    assert (first.debate_id, second.debate_id, third.debate_id) == (SLUG, f"{SLUG}-2", f"{SLUG}-3")
    assert _files(first.debate_dir) == before
    assert "## Round 2" not in second.output_path.read_text(encoding="utf-8")
    assert load_debate("t", f"{SLUG}-2", topic_dir).rounds == []


def test_cli_asking_twice_creates_a_suffixed_folder(topic_dir):
    runner = CliRunner()
    with patch("adversarial_wiki.llm.call", side_effect=list(DEBATE_RESPONSES)):
        runner.invoke(cli, ["debate", "--topic", "t", "--question", QUESTION], input="stop\n")
    first = topic_dir / "debates" / SLUG / "output.md"
    before = first.read_bytes()
    responses = list(DEBATE_RESPONSES)
    responses[2] = "A different pro argument."
    with patch("adversarial_wiki.llm.call", side_effect=responses):
        result = runner.invoke(cli, ["debate", "--topic", "t", "--question", QUESTION], input="stop\n")
    assert result.exit_code == 0, result.output
    second = topic_dir / "debates" / f"{SLUG}-2" / "output.md"
    assert first.read_bytes() == before
    assert "A different pro argument." in second.read_text(encoding="utf-8")
    assert f"Debate saved to: {Path('topics') / 't' / 'debates' / f'{SLUG}-2' / 'output.md'}" in result.output


def test_existing_legacy_debate_folder_is_not_overwritten(topic_dir):
    legacy = topic_dir / "debates" / SLUG
    legacy.mkdir(parents=True)
    (legacy / "output.md").write_text("# Old debate\n", encoding="utf-8")
    session = _start(topic_dir)
    assert session.debate_id == f"{SLUG}-2"
    assert (legacy / "output.md").read_text(encoding="utf-8") == "# Old debate\n"
    assert not (legacy / STATE_FILENAME).exists()


def test_question_without_letters_gets_a_fallback_folder(topic_dir):
    session = _start(topic_dir, question="???")
    assert session.debate_id == "debate"
    assert session.output_path.is_file()


# ---------------------------------------------------------------------------
# Resume from state.json
# ---------------------------------------------------------------------------

_START_IN_CHILD = """
import sys
sys.path.insert(0, sys.argv[1])
from pathlib import Path
from unittest.mock import patch
from adversarial_wiki.debate import start_debate
from adversarial_wiki.reporting import NullReporter
responses = [
    '["alpha"]', '["beta"]', "Pro argument.", "Con argument.",
    "## Before You Decide, Answer These\\n1. Q1\\n2. Q2\\n3. Q3",
]
with patch("adversarial_wiki.llm.call", side_effect=responses):
    s = start_debate("t", "Is alpha better than beta?", Path(sys.argv[2]), reporter=NullReporter())
print(s.debate_id)
"""


def test_debate_resumes_in_a_new_process_after_the_first_exits(topic_dir):
    child = subprocess.run(
        [sys.executable, "-c", _START_IN_CHILD, str(SRC), str(topic_dir)],
        capture_output=True, text=True, timeout=60, check=True,
    )
    debate_id = child.stdout.strip()
    assert debate_id == SLUG
    # The wiki changes after the debate started; the resumed round must use
    # the articles the debate was argued from.
    shutil.rmtree(topic_dir / "wiki")

    with patch("adversarial_wiki.llm.call", return_value=FOLLOWUPS[0]) as mock_llm:
        session = answer_round("t", debate_id, "Resumed answer.", topic_dir, reporter=NullReporter())

    user_prompt = mock_llm.call_args.args[1]
    assert "Alpha body." in user_prompt and "Beta body." in user_prompt
    assert "Round 1 answers:\nResumed answer." in user_prompt
    assert "### Pro argues:\nPro argument." in user_prompt
    text = session.output_path.read_text(encoding="utf-8")
    assert text.endswith(
        "\n---\n\n## Round 2\n\n### Your Answers\n\nResumed answer.\n\n" + FOLLOWUPS[0] + "\n"
    )


def test_resumed_rounds_accumulate_answers_in_order(topic_dir):
    session = _start(topic_dir)
    with patch("adversarial_wiki.llm.call", side_effect=FOLLOWUPS) as mock_llm:
        answer_round("t", session.debate_id, "one", topic_dir, reporter=NullReporter())
        answer_round("t", session.debate_id, "two", topic_dir, reporter=NullReporter())
    second_prompt = mock_llm.call_args_list[1].args[1]
    assert "Round 1 answers:\none\n\nRound 2 answers:\ntwo" in second_prompt
    loaded = load_debate("t", session.debate_id, topic_dir)
    assert [r["round"] for r in loaded.rounds] == [2, 3]
    assert loaded.answers == ["one", "two"]


def test_cli_debate_can_be_resumed_through_the_api(topic_dir):
    with patch("adversarial_wiki.llm.call", side_effect=DEBATE_RESPONSES + FOLLOWUPS[:1]):
        CliRunner().invoke(
            cli, ["debate", "--topic", "t", "--question", QUESTION], input="cli answer\nstop\n",
        )
    with patch("adversarial_wiki.llm.call", return_value=FOLLOWUPS[1]):
        session = answer_round("t", SLUG, "api answer", topic_dir, reporter=NullReporter())
    text = session.output_path.read_text(encoding="utf-8")
    assert text.index("## Round 2") < text.index("cli answer") < text.index("## Round 3")
    assert text.index("## Round 3") < text.index("api answer")


def test_answer_round_reports_the_cli_round_events(topic_dir):
    session = _start(topic_dir)

    class Rec(NullReporter):
        def __init__(self):
            self.events = []

        def stage(self, name, message, *, side=None):
            self.events.append(("stage", name, message))

        def log(self, message):
            self.events.append(("log", message))

    rec = Rec()
    with patch("adversarial_wiki.llm.call", return_value=FOLLOWUPS[0]):
        answer_round("t", session.debate_id, "a", topic_dir, reporter=rec)
    assert rec.events == [
        ("log", ""),
        ("stage", "followup", "[Round 2] Generating follow-up questions..."),
        ("log", ""),
        ("log", "=" * 60),
        ("log", FOLLOWUPS[0]),
    ]


def test_round_limit_is_enforced_and_recorded(topic_dir):
    session = _start(topic_dir)
    with patch("adversarial_wiki.llm.call", return_value=FOLLOWUPS[0]):
        for i in range(_MAX_ROUNDS):
            session = answer_round("t", session.debate_id, f"answer {i}", topic_dir, reporter=NullReporter())
    assert session.status == "complete"
    state = json.loads(session.state_path.read_text(encoding="utf-8"))
    assert state["status"] == "complete" and len(state["rounds"]) == _MAX_ROUNDS
    with patch("adversarial_wiki.llm.call") as mock_llm, pytest.raises(DebateStateError, match="limit"):
        answer_round("t", session.debate_id, "one more", topic_dir, reporter=NullReporter())
    mock_llm.assert_not_called()


def test_load_debate_changes_nothing(topic_dir):
    session = _start(topic_dir)
    before = _files(session.debate_dir)
    loaded = load_debate("t", session.debate_id, topic_dir)
    assert loaded.question == QUESTION and loaded.latest_questions == DEBATE_RESPONSES[-1]
    assert _files(session.debate_dir) == before


# ---------------------------------------------------------------------------
# Failures and cancellation never damage a debate
# ---------------------------------------------------------------------------

def test_cancelled_answer_round_writes_nothing(topic_dir):
    session = _start(topic_dir)
    before = _files(session.debate_dir)
    token = CancelToken()
    token.cancel()
    with patch("adversarial_wiki.llm.call") as mock_llm, pytest.raises(Cancelled):
        answer_round("t", session.debate_id, "a", topic_dir, reporter=NullReporter(), cancel=token)
    mock_llm.assert_not_called()
    assert _files(session.debate_dir) == before


def test_llm_failure_in_answer_round_writes_nothing(topic_dir):
    session = _start(topic_dir)
    before = _files(session.debate_dir)
    with patch("adversarial_wiki.llm.call", side_effect=LLMError("down")), pytest.raises(LLMError):
        answer_round("t", session.debate_id, "a", topic_dir, reporter=NullReporter())
    assert _files(session.debate_dir) == before


def test_cancelled_start_debate_creates_no_folder(topic_dir):
    token = CancelToken()
    calls = iter(DEBATE_RESPONSES)

    def fake(*args, **kwargs):
        token.cancel()
        return next(calls)

    with patch("adversarial_wiki.llm.call", side_effect=fake), pytest.raises(Cancelled):
        start_debate("t", QUESTION, topic_dir, reporter=NullReporter(), cancel=token)
    assert not (topic_dir / "debates").exists() or not any((topic_dir / "debates").iterdir())


def test_failure_saving_state_leaves_both_files_unchanged(topic_dir, monkeypatch):
    session = _start(topic_dir)
    before = _files(session.debate_dir)
    monkeypatch.setattr(debate, "atomic_write_text", lambda *a, **k: (_ for _ in ()).throw(OSError("disk full")))
    with patch("adversarial_wiki.llm.call", return_value=FOLLOWUPS[0]), pytest.raises(OSError):
        answer_round("t", session.debate_id, "a", topic_dir, reporter=NullReporter())
    assert _files(session.debate_dir) == before


@pytest.mark.parametrize("written", ["none", "half", "all"])
def test_interrupted_append_is_finished_exactly_once(topic_dir, monkeypatch, written):
    """Crash after state.json recorded the round but before output.md had all of it."""
    session = _start(topic_dir)
    real_apply = debate._apply_pending

    def crash(output_path, pending):
        data = debate._disk_bytes(pending["text"])
        part = {"none": b"", "half": data[: len(data) // 2], "all": data}[written]
        with output_path.open("ab") as f:
            f.write(part)
        raise KeyboardInterrupt  # stands in for the process dying

    monkeypatch.setattr(debate, "_apply_pending", crash)
    with patch("adversarial_wiki.llm.call", return_value=FOLLOWUPS[0]), pytest.raises(KeyboardInterrupt):
        answer_round("t", session.debate_id, "first", topic_dir, reporter=NullReporter())
    monkeypatch.setattr(debate, "_apply_pending", real_apply)

    state = json.loads(session.state_path.read_text(encoding="utf-8"))
    assert state["pending_append"] is not None

    with patch("adversarial_wiki.llm.call", return_value=FOLLOWUPS[1]):
        answer_round("t", session.debate_id, "second", topic_dir, reporter=NullReporter())

    text = session.output_path.read_text(encoding="utf-8")
    assert text.count("## Round 2") == 1 and text.count("first") == 1
    assert text.count("## Round 3") == 1
    assert text.endswith(debate._format_round(3, "second", FOLLOWUPS[1]))
    state = json.loads(session.state_path.read_text(encoding="utf-8"))
    assert state["pending_append"] is None and [r["round"] for r in state["rounds"]] == [2, 3]


# ---------------------------------------------------------------------------
# Bad input
# ---------------------------------------------------------------------------

def test_legacy_debate_without_state_cannot_be_resumed(topic_dir):
    legacy = topic_dir / "debates" / "old"
    legacy.mkdir(parents=True)
    (legacy / "output.md").write_text("# Old\n", encoding="utf-8")
    with patch("adversarial_wiki.llm.call") as mock_llm, pytest.raises(DebateStateError, match="older version"):
        answer_round("t", "old", "a", topic_dir, reporter=NullReporter())
    mock_llm.assert_not_called()
    assert (legacy / "output.md").read_text(encoding="utf-8") == "# Old\n"


@pytest.mark.parametrize("debate_id", ["", ".", "..", "../t", "a/b", "a\\b", " x", "C:x"])
def test_invalid_debate_ids_are_rejected(topic_dir, debate_id):
    with pytest.raises(DebateNotFound):
        answer_round("t", debate_id, "a", topic_dir, reporter=NullReporter())


def test_unknown_debate_is_not_found(topic_dir):
    with pytest.raises(DebateNotFound, match="not found"):
        load_debate("t", "nope", topic_dir)


@pytest.mark.parametrize("answer", ["", "   ", "\n"])
def test_blank_answer_is_rejected(topic_dir, answer):
    session = _start(topic_dir)
    with patch("adversarial_wiki.llm.call") as mock_llm, pytest.raises(DebateStateError, match="empty"):
        answer_round("t", session.debate_id, answer, topic_dir, reporter=NullReporter())
    mock_llm.assert_not_called()


@pytest.mark.parametrize("content", ["not json", "[]", '{"version": 99}', '{"version": 1}'])
def test_damaged_state_is_reported(topic_dir, content):
    session = _start(topic_dir)
    session.state_path.write_text(content, encoding="utf-8")
    with pytest.raises(DebateStateError):
        load_debate("t", session.debate_id, topic_dir)


def test_concurrent_round_on_the_same_debate_fails_fast(topic_dir):
    session = _start(topic_dir)
    started, release = threading.Event(), threading.Event()

    def holder():
        with _round_lock(session.debate_dir):
            started.set()
            release.wait(10)

    t = threading.Thread(target=holder)
    t.start()
    started.wait(10)
    try:
        with patch("adversarial_wiki.llm.call") as mock_llm, \
             pytest.raises(DebateStateError, match="already taking a round"):
            answer_round("t", session.debate_id, "a", topic_dir, reporter=NullReporter())
        mock_llm.assert_not_called()
    finally:
        release.set()
        t.join()


def test_run_debate_without_answer_source_still_saves_state(topic_dir):
    with patch("adversarial_wiki.llm.call", side_effect=list(DEBATE_RESPONSES)):
        output_path = run_debate("t", QUESTION, topic_dir, reporter=NullReporter())
    assert (output_path.parent / STATE_FILENAME).is_file()
    assert load_debate("t", output_path.parent.name, topic_dir).rounds == []
