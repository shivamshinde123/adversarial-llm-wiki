"""Tests for the Reporter / CancelToken layer and typed errors (issue 22).

Every LLM, search and fetch call is mocked; nothing reaches the network.
"""

from __future__ import annotations

import threading
from pathlib import Path
from unittest.mock import patch

import pytest
from click.testing import CliRunner

from adversarial_wiki import errors
from adversarial_wiki.cli import cli
from adversarial_wiki.compiler import compile_wiki
from adversarial_wiki.console import ConsoleReporter
from adversarial_wiki.debate import _clarifying_loop, run_debate
from adversarial_wiki.errors import Cancelled
from adversarial_wiki.lint import run_lint
from adversarial_wiki.reporting import (
    CancelToken,
    NullReporter,
    Reporter,
    checkpoint,
    resolve_reporter,
)
from adversarial_wiki.research import _fetch_sources, _search, run_research
from adversarial_wiki.sources import _fetch_urls

LIBRARY_MODULES = ("compiler", "research", "debate", "lint", "sources", "llm")

ARTICLE = "## Overview\nBody.\n\n## Summary\nOne. Two."
ASSUMPTIONS = (
    "### Wiki A assumes:\nX\n\n### Wiki B assumes:\nY\n\n"
    "## Before You Decide, Answer These\n1. Q1\n2. Q2\n3. Q3"
)


class RecordingReporter:
    """Reporter that records every event as a tuple, in order."""

    def __init__(self) -> None:
        self.events: list[tuple] = []

    def stage(self, name, message, *, side=None):
        self.events.append(("stage", name, side, message))

    def progress(self, name, current, total, *, side=None):
        self.events.append(("progress", name, side, current, total))

    def warning(self, message, *, side=None):
        self.events.append(("warning", side, message))

    def log(self, message):
        self.events.append(("log", message))

    def of(self, kind):
        return [e for e in self.events if e[0] == kind]


def _cancel_after(n: int, token: CancelToken, results):
    """Side effect for a mocked call: returns results in order, sets token after n calls."""
    results = iter(results)
    count = {"n": 0}

    def effect(*args, **kwargs):
        count["n"] += 1
        if count["n"] >= n:
            token.cancel()
        return next(results)

    return effect


def _make_wikis(topic_dir: Path) -> None:
    for side in ("pro", "con"):
        wiki = topic_dir / "wiki" / side
        wiki.mkdir(parents=True)
        (wiki / "index.md").write_text("## [[alpha]]\nAbout alpha.", encoding="utf-8")
        (wiki / "alpha.md").write_text("# Alpha\n\nAlpha body.", encoding="utf-8")
    (topic_dir / "debates").mkdir()


# ---------------------------------------------------------------------------
# Module boundaries
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("module", LIBRARY_MODULES)
def test_library_modules_do_not_reference_click(module):
    import adversarial_wiki

    path = Path(adversarial_wiki.__file__).parent / f"{module}.py"
    assert "click" not in path.read_text(encoding="utf-8")


def test_reporter_implementations_satisfy_protocol():
    assert isinstance(NullReporter(), Reporter)
    assert isinstance(ConsoleReporter(), Reporter)
    assert isinstance(RecordingReporter(), Reporter)


def test_resolve_reporter_defaults_to_console_and_keeps_given():
    assert isinstance(resolve_reporter(None), ConsoleReporter)
    given = NullReporter()
    assert resolve_reporter(given) is given


# ---------------------------------------------------------------------------
# ConsoleReporter output format
# ---------------------------------------------------------------------------

def test_console_reporter_formats(capsys):
    r = ConsoleReporter()
    r.stage("search", "Searching: a, b", side="pro")
    r.stage("retrieve", "Identifying relevant articles...")
    r.progress("articles", 1, 3, side="pro")
    r.warning("no search results found.", side="con")
    r.warning("could not fetch https://x")
    r.log("verbatim line")
    r.log("")
    out, err = capsys.readouterr()
    assert out == (
        "  [pro] Searching: a, b\n"
        "  Identifying relevant articles...\n"
        "verbatim line\n"
        "\n"
    )
    assert err == (
        "  [con] Warning: no search results found.\n"
        "  Warning: could not fetch https://x\n"
    )


@patch("click.prompt", return_value="an answer")
def test_console_reporter_ask_uses_original_prompt(mock_prompt):
    assert ConsoleReporter().ask("Your answers", "stop") == "an answer"
    mock_prompt.assert_called_once_with("\nYour answers", default="stop", prompt_suffix="\n> ")


# ---------------------------------------------------------------------------
# CancelToken
# ---------------------------------------------------------------------------

def test_cancel_token_basics():
    token = CancelToken()
    assert not token.cancelled
    token.raise_if_cancelled()  # no-op
    checkpoint(token)
    checkpoint(None)
    token.cancel()
    token.cancel()  # idempotent
    assert token.cancelled
    with pytest.raises(Cancelled, match="Cancelled."):
        token.raise_if_cancelled()
    with pytest.raises(Cancelled):
        checkpoint(token)


def test_cancel_token_can_be_set_from_another_thread():
    token = CancelToken()
    t = threading.Thread(target=token.cancel)
    t.start()
    t.join()
    assert token.cancelled


# ---------------------------------------------------------------------------
# Reporter events in order
# ---------------------------------------------------------------------------

@patch("adversarial_wiki.llm.call")
def test_compile_wiki_emits_progress_in_order(mock_llm, tmp_path):
    mock_llm.side_effect = ['["Alpha", "Beta"]', ARTICLE, ARTICLE, "[]"]
    rec = RecordingReporter()

    compile_wiki("t", "pro", [("a.txt", "text")], tmp_path, reporter=rec)

    assert rec.events == [
        ("progress", "compile", "pro", 1, 5),
        ("progress", "compile", "pro", 2, 5),
        ("progress", "articles", "pro", 1, 2),
        ("progress", "articles", "pro", 2, 2),
        ("progress", "compile", "pro", 3, 5),
        ("progress", "compile", "pro", 4, 5),
        ("progress", "compile", "pro", 5, 5),
    ]


@patch("adversarial_wiki.research._fetch_sources")
@patch("adversarial_wiki.research._search")
@patch("adversarial_wiki.llm.call")
def test_run_research_emits_stages_in_order(mock_llm, mock_search, mock_fetch, tmp_path):
    mock_llm.side_effect = [
        '["pro q"]', '["Alpha"]', ARTICLE, "[]",   # pro: queries, concepts, article, contradictions
        '["con q"]',                               # con: queries (then no search results)
    ]
    mock_search.side_effect = [
        [{"url": "https://e.com/a", "title": "A", "snippet": "", "query": "pro q"}],
        [],
    ]
    mock_fetch.return_value = (
        [("a.txt", "content")],
        [{"url": "https://e.com/a", "title": "A", "retrieved": "2026-01-01", "used_in": []}],
    )
    rec = RecordingReporter()

    outcomes = run_research("t", None, None, tmp_path, reporter=rec)

    assert outcomes == {"pro": "compiled", "con": "no_search_results"}
    non_progress = [e for e in rec.events if e[0] != "progress"]
    assert non_progress == [
        ("stage", "queries", "pro", "Generating search queries..."),
        ("stage", "search", "pro", "Searching: pro q"),
        ("stage", "fetch", "pro", "Fetching 1 sources..."),
        ("stage", "compile", "pro", "Compiling wiki from 1 source(s)..."),
        ("stage", "done", "pro", "Done."),
        ("stage", "queries", "con", "Generating search queries..."),
        ("stage", "search", "con", "Searching: con q"),
        ("warning", "con", "no search results found."),
    ]
    # The reporter is passed through to the compiler.
    assert ("progress", "compile", "pro", 5, 5) in rec.events


@patch("adversarial_wiki.llm.call")
def test_run_debate_emits_events_in_order_and_uses_ask(mock_llm, tmp_path):
    _make_wikis(tmp_path)
    mock_llm.side_effect = [
        '["alpha"]', '["alpha"]', "Pro arg.", "Con arg.", ASSUMPTIONS,
        "### New Questions Based On Your Answers\n1. A\n2. B\n3. C",
    ]
    answers = iter(["my answer", "stop"])
    prompts = []

    def ask(message, default):
        prompts.append((message, default))
        return next(answers)

    rec = RecordingReporter()
    output_path = run_debate("t", "Q?", tmp_path, reporter=rec, ask=ask)

    assert output_path.name == "output.md"
    assert "## Round 2" in output_path.read_text(encoding="utf-8")
    assert prompts == [("Your answers (press Enter or type 'stop' to finish)", "stop")] * 2
    stages = [(e[1], e[3]) for e in rec.of("stage")]
    assert stages == [
        ("retrieve", "Identifying relevant articles..."),
        ("retrieved", "Loaded 1 pro article(s), 1 con article(s)."),
        ("argue_pro", "[Call 1/3] Pro side arguing..."),
        ("argue_con", "[Call 2/3] Con side arguing..."),
        ("assumptions", "[Call 3/3] Surfacing hidden assumptions..."),
        ("followup", "[Round 2] Generating follow-up questions..."),
    ]
    assert [e[3:] for e in rec.of("progress")] == [(1, 3), (2, 3), (3, 3)]
    logs = [e[1] for e in rec.of("log")]
    assert f"Debate saved to: {output_path}" in logs
    assert "Answer the clarifying questions above, or type 'stop' to finish." in logs


@patch("click.prompt")
@patch("adversarial_wiki.llm.call")
def test_clarifying_loop_skipped_without_answer_source(mock_llm, mock_prompt, tmp_path):
    output = tmp_path / "output.md"
    output.write_text("# Initial\n", encoding="utf-8")

    _clarifying_loop("t", "q", "p", "c", [], [], output, reporter=NullReporter())

    mock_prompt.assert_not_called()
    mock_llm.assert_not_called()
    assert output.read_text(encoding="utf-8") == "# Initial\n"


def test_run_lint_reports_through_reporter(tmp_path):
    rec = RecordingReporter()
    assert run_lint("t", tmp_path, reporter=rec) is False
    assert rec.events == [
        ("log", "[pro] FAILED — 1 issue(s) found:"),
        ("log", "  - wiki/pro/ does not exist"),
        ("log", "[con] FAILED — 1 issue(s) found:"),
        ("log", "  - wiki/con/ does not exist"),
    ]


@patch("trafilatura.extract", return_value=None)
@patch("trafilatura.fetch_url")
def test_fetch_urls_warnings_go_to_reporter(mock_fetch, mock_extract):
    mock_fetch.side_effect = [None, "<html/>", RuntimeError("boom")]
    rec = RecordingReporter()

    _fetch_urls(["https://a", "https://b", "https://c"], reporter=rec)

    assert rec.events == [
        ("warning", None, "could not fetch https://a"),
        ("warning", None, "no content extracted from https://b"),
        ("warning", None, "error fetching https://c: boom"),
    ]


# ---------------------------------------------------------------------------
# Cancellation at each checkpoint
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("cancel_after", [0, 1, 2, 3])
@patch("adversarial_wiki.llm.call")
def test_compile_wiki_cancels_before_next_llm_call(mock_llm, cancel_after, tmp_path):
    # 4 LLM calls in total: concepts, article Alpha, article Beta, contradictions.
    token = CancelToken()
    if cancel_after == 0:
        token.cancel()
        mock_llm.return_value = '["Alpha", "Beta"]'
    else:
        mock_llm.side_effect = _cancel_after(
            cancel_after, token, ['["Alpha", "Beta"]', ARTICLE, ARTICLE, "[]"],
        )

    with pytest.raises(Cancelled):
        compile_wiki("t", "pro", [("a.txt", "x")], tmp_path, reporter=NullReporter(), cancel=token)

    assert mock_llm.call_count == cancel_after


@pytest.mark.parametrize("cancel_after", [0, 1, 2, 3, 4])
@patch("adversarial_wiki.llm.call")
def test_run_debate_cancels_before_next_llm_call(mock_llm, cancel_after, tmp_path):
    # 5 LLM calls: retrieve pro, retrieve con, pro argues, con argues, assumptions.
    _make_wikis(tmp_path)
    token = CancelToken()
    results = ['["alpha"]', '["alpha"]', "Pro.", "Con.", ASSUMPTIONS]
    if cancel_after == 0:
        token.cancel()
        mock_llm.side_effect = results
    else:
        mock_llm.side_effect = _cancel_after(cancel_after, token, results)

    with pytest.raises(Cancelled):
        run_debate("t", "Q?", tmp_path, reporter=NullReporter(), cancel=token,
                   ask=lambda m, d: "stop")

    assert mock_llm.call_count == cancel_after
    assert not list((tmp_path / "debates").rglob("output.md"))


@patch("adversarial_wiki.llm.call")
def test_clarifying_loop_cancels_before_prompt_and_followup(mock_llm, tmp_path):
    output = tmp_path / "output.md"
    output.write_text("# Initial\n", encoding="utf-8")
    token = CancelToken()
    asked = []

    def ask(message, default):
        asked.append(message)
        token.cancel()  # cancelled while the user is answering
        return "an answer"

    with pytest.raises(Cancelled):
        _clarifying_loop("t", "q", "p", "c", [], [], output,
                         reporter=NullReporter(), cancel=token, ask=ask)

    assert len(asked) == 1
    mock_llm.assert_not_called()
    assert output.read_text(encoding="utf-8") == "# Initial\n"


@patch("adversarial_wiki.llm.call")
def test_run_research_cancels_before_query_llm_call(mock_llm, tmp_path):
    token = CancelToken()
    token.cancel()
    with pytest.raises(Cancelled):
        run_research("t", None, None, tmp_path, reporter=NullReporter(), cancel=token)
    mock_llm.assert_not_called()


@patch("adversarial_wiki.llm.call")
def test_run_research_cancels_between_query_generation_and_search(mock_llm, tmp_path):
    token = CancelToken()
    mock_llm.side_effect = _cancel_after(1, token, ['["q"]'])

    with patch("ddgs.DDGS") as mock_ddgs, pytest.raises(Cancelled):
        run_research("t", None, None, tmp_path, reporter=NullReporter(), cancel=token)

    assert mock_llm.call_count == 1
    mock_ddgs.return_value.__enter__.return_value.text.assert_not_called()


def test_search_cancels_before_next_query():
    token = CancelToken()
    calls: list[str] = []

    class FakeDDGS:
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def text(self, query, max_results=5):
            calls.append(query)
            token.cancel()
            return [{"href": f"https://e.com/{query}", "title": query, "body": ""}]

    with patch("ddgs.DDGS", FakeDDGS), pytest.raises(Cancelled):
        _search(["q1", "q2", "q3"], reporter=NullReporter(), cancel=token)

    assert calls == ["q1"]


@patch("trafilatura.extract", return_value="text")
@patch("trafilatura.fetch_url")
def test_fetch_sources_cancels_before_next_fetch(mock_fetch, mock_extract):
    token = CancelToken()

    def fetch(url):
        token.cancel()
        return "<html/>"

    mock_fetch.side_effect = fetch
    results = [{"url": f"https://e.com/{i}", "title": str(i)} for i in range(3)]

    with pytest.raises(Cancelled):
        _fetch_sources(results, reporter=NullReporter(), cancel=token)

    assert mock_fetch.call_count == 1


@patch("trafilatura.extract", return_value="text")
@patch("trafilatura.fetch_url")
def test_fetch_urls_cancels_before_next_fetch(mock_fetch, mock_extract):
    token = CancelToken()

    def fetch(url):
        token.cancel()
        return "<html/>"

    mock_fetch.side_effect = fetch

    with pytest.raises(Cancelled):
        _fetch_urls(["https://a", "https://b"], reporter=NullReporter(), cancel=token)

    assert mock_fetch.call_count == 1


# ---------------------------------------------------------------------------
# Typed errors and their CLI messages
# ---------------------------------------------------------------------------

def test_error_hierarchy():
    for cls in (errors.MissingApiKey, errors.Cancelled, errors.LLMError,
                errors.TopicNotFound, errors.WikiNotCompiled, errors.InvalidTopicName):
        assert issubclass(cls, errors.WikiError)
    # Back-compat: topic validation errors are still ValueErrors.
    assert issubclass(errors.InvalidTopicName, ValueError)
    assert str(errors.Cancelled()) == "Cancelled."


@pytest.fixture
def in_tmp(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("ADVERSARIAL_WIKI_TOPICS_DIR", raising=False)
    return tmp_path


def test_cli_lint_topic_not_found_message(in_tmp):
    result = CliRunner().invoke(cli, ["lint", "--topic", "missing"])
    assert result.exit_code == 1
    assert "Error: Topic 'missing' not found." in result.output


def test_cli_debate_not_compiled_message(in_tmp):
    result = CliRunner().invoke(cli, ["debate", "--topic", "t", "--question", "Q?"])
    assert result.exit_code == 1
    assert "Error: Wiki not compiled for topic 't'. Run `compile` first." in result.output


def test_cli_invalid_topic_message(in_tmp):
    result = CliRunner().invoke(cli, ["compile", "--topic", "a/b", "--manual"])
    assert result.exit_code == 2
    assert "Invalid value for '--topic': topic must not contain path separators" in result.output


def test_cli_missing_api_key_message(in_tmp, monkeypatch):
    from adversarial_wiki import llm

    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-api03-ignored-0000000000")
    monkeypatch.setattr(llm, "_configured_api_key", None, raising=False)
    monkeypatch.setattr(llm, "_open", lambda *a: pytest.fail("no request may be sent"))
    (in_tmp / "topics" / "t" / "raw" / "pro").mkdir(parents=True)
    (in_tmp / "topics" / "t" / "raw" / "pro" / "a.md").write_text("text", encoding="utf-8")

    result = CliRunner().invoke(cli, ["compile", "--topic", "t", "--manual"])

    assert result.exit_code == 1
    assert (
        "Error: OPENROUTER_API_KEY is not set. Copy .env.example to .env and add your "
        "OpenRouter key (Anthropic keys no longer work)."
        in result.output
    )


@pytest.mark.parametrize("exc, message", [
    (errors.Cancelled(), "Error: Cancelled."),
    (errors.LLMError("OpenRouter's rate limit was reached (429). Wait a minute, then try again.",
                     kind="rate_limit", status=429),
     "Error: OpenRouter's rate limit was reached (429). Wait a minute, then try again."),
])
def test_cli_maps_library_errors_to_click_exceptions(in_tmp, exc, message):
    (in_tmp / "topics" / "t" / "raw" / "pro").mkdir(parents=True)
    (in_tmp / "topics" / "t" / "raw" / "pro" / "a.md").write_text("text", encoding="utf-8")

    with patch("adversarial_wiki.cli.compile_wiki", side_effect=exc):
        result = CliRunner().invoke(cli, ["compile", "--topic", "t", "--manual"])

    assert result.exit_code == 1
    assert message in result.output
    assert "Traceback" not in result.output


# ---------------------------------------------------------------------------
# Dependency noise
# ---------------------------------------------------------------------------

def test_trafilatura_import_adds_no_warning_to_stderr():
    """urllib3 2.8+ warns about optional SOCKS support when trafilatura is
    imported; the CLI must not print it. Runs in a fresh interpreter so the
    import is not already cached."""
    import subprocess
    import sys

    # Empty inputs reach the trafilatura import without any network call.
    code = (
        "from adversarial_wiki.sources import _fetch_urls; "
        "from adversarial_wiki.research import _fetch_sources; "
        "_fetch_urls([]); _fetch_sources([]); print('ok')"
    )
    result = subprocess.run(
        [sys.executable, "-W", "default", "-c", code],
        capture_output=True, text=True, timeout=120, check=False,
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == "ok"
    assert "SOCKS support" not in result.stderr


@patch("adversarial_wiki.research._fetch_sources", return_value=([], []))
@patch("adversarial_wiki.research._search")
@patch("adversarial_wiki.llm.call", side_effect=['["pro q"]', '["con q"]'])
def test_run_research_reports_sides_with_no_fetchable_content(mock_llm, mock_search, mock_fetch, tmp_path):
    mock_search.return_value = [{"url": "https://e.com/a", "title": "A", "snippet": "", "query": "q"}]

    outcomes = run_research("t", None, None, tmp_path, reporter=NullReporter())

    assert outcomes == {"pro": "no_content", "con": "no_content"}
