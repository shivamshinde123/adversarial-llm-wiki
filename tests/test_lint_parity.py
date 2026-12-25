"""The desktop Health tab (helper ``lint.run``) reports what ``adversarial-wiki lint`` prints.

The fixture topics in ``desktop/test/fixtures/lint-topics`` have known lint
issues of every kind the CLI reports (plus one clean topic). They are stored
with the Con side as ``con-side/`` because ``con`` is a Windows reserved
device name that Git for Windows will not check out; each test copies them
into the CLI layout first, as ``desktop/test/fixtures/cli-topics.ts`` does.

The CLI runs in a subprocess with no API key. The helper is the real one
(not the fake-LLM entry point) and is configured with no key. Lint makes no
model or network call, so neither run needs one.
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from adversarial_wiki.lint import LintIssue, lint_topic, lint_topic_details, run_lint
from tests.test_server import TIMEOUT, Sidecar

REPO = Path(__file__).resolve().parent.parent
STORED = REPO / "desktop" / "test" / "fixtures" / "lint-topics"
TOPICS = ("lint-auto", "lint-clean", "lint-empty", "lint-manual")

CLI = "from adversarial_wiki.cli import cli\ncli(prog_name='adversarial-wiki')\n"

# What the fixtures are known to contain: (message, page) per side.
EXPECTED = {
    "lint-manual": {
        "pro": [
            ("Orphaned page: orphan-notes.md (not referenced in index.md)", "orphan-notes.md"),
            ("Broken link in index.md: [[Missing Concept]]", "index.md"),
            ("Broken link in four-day-week.md: [[nowhere-page]]", "four-day-week.md"),
            ("Broken link in retention-gains.md: [[<img src=x onerror=alert(1)>]]", "retention-gains.md"),
        ],
        "con": [
            ("index.md is missing", None),
            ("Broken link in hidden-costs.md: [[coverage-gaps]]", "hidden-costs.md"),
        ],
    },
    "lint-auto": {
        "pro": [
            ("sources.json: used_in 'ghost-article.md' does not exist", None),
            ("audit-trails.md: missing frontmatter", "audit-trails.md"),
            ("cited-claims.md: frontmatter missing 'compiled'", "cited-claims.md"),
        ],
        "con": [("sources.json is malformed or unreadable", None)],
    },
    "lint-empty": {
        "pro": [("wiki/pro/ has no concept pages", None)],
        "con": [("wiki/con/ does not exist", None)],
    },
    "lint-clean": {"pro": [], "con": []},
}

_HEADER = re.compile(r"^\[(pro|con)\] (PASSED|FAILED) — ")


@pytest.fixture
def topics_dir(tmp_path: Path) -> Path:
    """The fixture topics in the CLI layout (``con-side`` renamed to ``con``)."""
    target = tmp_path / "topics"
    shutil.copytree(STORED, target)
    for stored in sorted(target.rglob("con-side"), key=lambda p: len(p.parts), reverse=True):
        stored.rename(stored.with_name("con"))
    return target


def _cli_lint(tmp_path: Path, topics_dir: Path, topic: str) -> subprocess.CompletedProcess:
    env = {k: v for k, v in os.environ.items() if not k.startswith("ADVERSARIAL_WIKI_")}
    env.pop("ANTHROPIC_API_KEY", None)
    return subprocess.run(
        [sys.executable, "-I", "-X", "utf8", "-c", CLI, "lint", "--topic", topic, "--topics-dir", str(topics_dir)],
        cwd=tmp_path, env=env, capture_output=True, encoding="utf-8", timeout=TIMEOUT,
    )


def _parse_cli(stdout: str) -> dict[str, dict]:
    """``{side: {"passed", "issues"}}`` from the CLI's report lines."""
    sides: dict[str, dict] = {}
    current = None
    for line in stdout.splitlines():
        header = _HEADER.match(line)
        if header:
            current = {"passed": header.group(2) == "PASSED", "issues": []}
            sides[header.group(1)] = current
        elif line.startswith("  - "):
            assert current is not None, stdout
            current["issues"].append(line[4:])
        else:
            assert line == "", f"unexpected CLI line {line!r}"
    return sides


def test_fixtures_hold_the_known_issues(topics_dir):
    for topic, sides in EXPECTED.items():
        details = lint_topic_details(topics_dir / topic)
        assert {side: [tuple(i) for i in issues] for side, issues in details.items()} == sides, topic
        assert lint_topic(topics_dir / topic) == {s: [m for m, _ in issues] for s, issues in sides.items()}


def test_helper_lint_matches_the_cli_on_every_fixture_topic_offline_with_no_key(tmp_path, topics_dir):
    sc = Sidecar(tmp_path, fake=False)
    try:
        # No api_key: lint must not need one.
        sc.result("configure", {"topics_dir": str(topics_dir)})
        for topic in TOPICS:
            completed = _cli_lint(tmp_path, topics_dir, topic)
            assert completed.returncode in (0, 1), completed.stdout + completed.stderr
            cli = _parse_cli(completed.stdout)

            app = sc.result("lint.run", {"topic": topic})
            assert app["topic"] == topic
            assert app["passed"] is (completed.returncode == 0), topic
            assert set(app["sides"]) == set(cli) == {"pro", "con"}
            for side in ("pro", "con"):
                got = app["sides"][side]
                assert got["passed"] is cli[side]["passed"], (topic, side)
                assert got["issues"] == cli[side]["issues"], (topic, side)
                assert [d["message"] for d in got["details"]] == got["issues"]
                assert [(d["message"], d["page"]) for d in got["details"]] == EXPECTED[topic][side]
    finally:
        assert sc.close() == 0
    assert "Traceback" not in sc.stderr


def test_an_unreadable_page_points_at_that_page(tmp_path, monkeypatch):
    wiki = tmp_path / "wiki" / "pro"
    wiki.mkdir(parents=True)
    (wiki / "index.md").write_text("[[alpha]]\n", encoding="utf-8")
    (wiki / "alpha.md").write_text("# Alpha\n", encoding="utf-8")
    real = Path.read_text

    def read_text(self, *args, **kwargs):
        # Readable for the orphan check through index.md, unreadable as a page.
        if self.name == "alpha.md":
            raise PermissionError("locked")
        return real(self, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", read_text)
    assert lint_topic_details(tmp_path)["pro"] == [LintIssue("Could not read alpha.md", "alpha.md")]


def test_cli_output_is_unchanged_by_the_structured_issues(topics_dir, capsys):
    assert run_lint("lint-manual", topics_dir / "lint-manual") is False
    out = capsys.readouterr().out
    assert out.splitlines()[:2] == [
        "[pro] FAILED — 4 issue(s) found:",
        "  - Orphaned page: orphan-notes.md (not referenced in index.md)",
    ]
    assert run_lint("lint-clean", topics_dir / "lint-clean") is True
    assert capsys.readouterr().out.splitlines() == [
        "[pro] PASSED — no issues found.",
        "[con] PASSED — no issues found.",
    ]
