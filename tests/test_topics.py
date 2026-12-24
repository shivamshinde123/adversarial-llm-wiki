"""Tests for the topics root (--topics-dir / env var) and topic-name validation (issue 22)."""

from __future__ import annotations

from pathlib import Path
from unittest.mock import patch

import pytest
from click.testing import CliRunner

from adversarial_wiki.cli import cli
from adversarial_wiki.utils import (
    TOPICS_DIR,
    TOPICS_DIR_ENV_VAR,
    get_topic_dir,
    get_topics_dir,
    init_topic_dirs,
)

ENV = TOPICS_DIR_ENV_VAR


@pytest.fixture
def in_tmp(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv(ENV, raising=False)
    return tmp_path


# ---------------------------------------------------------------------------
# Library resolution
# ---------------------------------------------------------------------------

def test_env_var_name():
    assert ENV == "ADVERSARIAL_WIKI_TOPICS_DIR"


def test_default_topics_dir_is_relative_topics(in_tmp):
    assert TOPICS_DIR == Path("topics")
    assert get_topics_dir() == Path("topics")
    assert get_topic_dir("t") == Path("topics") / "t"


def test_env_var_sets_topics_dir(in_tmp, monkeypatch):
    monkeypatch.setenv(ENV, str(in_tmp / "elsewhere"))
    assert get_topics_dir() == in_tmp / "elsewhere"
    assert get_topic_dir("t") == in_tmp / "elsewhere" / "t"


def test_blank_env_var_is_ignored(in_tmp, monkeypatch):
    monkeypatch.setenv(ENV, "  ")
    assert get_topics_dir() == Path("topics")


def test_explicit_topics_dir_overrides_env_var(in_tmp, monkeypatch):
    monkeypatch.setenv(ENV, str(in_tmp / "from-env"))
    assert get_topics_dir(in_tmp / "explicit") == in_tmp / "explicit"
    assert get_topic_dir("t", str(in_tmp / "explicit")) == in_tmp / "explicit" / "t"


def test_topics_dir_expands_user(in_tmp, monkeypatch):
    monkeypatch.setenv("HOME", str(in_tmp))
    monkeypatch.setenv("USERPROFILE", str(in_tmp))
    assert get_topics_dir("~/wiki-topics") == in_tmp / "wiki-topics"


def test_init_topic_dirs_uses_topics_dir(in_tmp):
    root = in_tmp / "custom"
    topic_dir = init_topic_dirs("t", "manual", root)
    assert topic_dir == root / "t"
    assert (root / "t" / "raw" / "pro").is_dir()
    assert not (in_tmp / "topics").exists()


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def test_cli_compile_default_location_unchanged(in_tmp):
    result = CliRunner().invoke(cli, ["compile", "--topic", "t", "--manual"])

    assert result.exit_code == 0, result.output
    assert f"Initialized topic directory: {Path('topics') / 't'}" in result.output
    assert (in_tmp / "topics" / "t" / "raw" / "con").is_dir()


def test_cli_compile_with_topics_dir_option(in_tmp):
    result = CliRunner().invoke(
        cli, ["compile", "--topic", "t", "--manual", "--topics-dir", "custom"],
    )

    assert result.exit_code == 0, result.output
    assert f"Initialized topic directory: {Path('custom') / 't'}" in result.output
    assert (in_tmp / "custom" / "t" / "raw" / "pro").is_dir()
    assert not (in_tmp / "topics").exists()


def test_cli_compile_with_env_var(in_tmp, monkeypatch):
    monkeypatch.setenv(ENV, "from-env")

    result = CliRunner().invoke(cli, ["compile", "--topic", "t", "--manual"])

    assert result.exit_code == 0, result.output
    assert (in_tmp / "from-env" / "t" / "wiki" / "pro").is_dir()
    assert not (in_tmp / "topics").exists()


def test_cli_option_beats_env_var(in_tmp, monkeypatch):
    monkeypatch.setenv(ENV, "from-env")

    result = CliRunner().invoke(
        cli, ["compile", "--topic", "t", "--manual", "--topics-dir", "from-option"],
    )

    assert result.exit_code == 0, result.output
    assert (in_tmp / "from-option" / "t").is_dir()
    assert not (in_tmp / "from-env").exists()


def test_cli_lint_with_topics_dir(in_tmp):
    (in_tmp / "custom" / "t").mkdir(parents=True)

    found = CliRunner().invoke(cli, ["lint", "--topic", "t", "--topics-dir", "custom"])
    missing = CliRunner().invoke(cli, ["lint", "--topic", "t"])

    assert "wiki/pro/ does not exist" in found.output
    assert found.exit_code == 1
    assert "Error: Topic 't' not found." in missing.output


@patch("adversarial_wiki.cli.run_debate")
def test_cli_debate_with_env_var(mock_run_debate, in_tmp, monkeypatch):
    for side in ("pro", "con"):
        wiki = in_tmp / "env-root" / "t" / "wiki" / side
        wiki.mkdir(parents=True)
        (wiki / "index.md").write_text("# index", encoding="utf-8")
    monkeypatch.setenv(ENV, str(in_tmp / "env-root"))

    result = CliRunner().invoke(cli, ["debate", "--topic", "t", "--question", "Q?"])

    assert result.exit_code == 0, result.output
    assert mock_run_debate.call_args[0][2] == in_tmp / "env-root" / "t"


def test_cli_help_lists_topics_dir():
    for command in ("compile", "debate", "lint"):
        result = CliRunner().invoke(cli, [command, "--help"])
        assert "--topics-dir" in result.output
        assert ENV in result.output
