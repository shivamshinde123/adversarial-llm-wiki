"""CLI entry point for adversarial-wiki.

This module wires the Click commands and configures logging for the
CLI process. Library modules only create module-scoped loggers; the
CLI decides verbosity and formatting so downstream consumers can
import the library without side-effects.

Library code reports progress through ``ConsoleReporter`` and raises the
typed errors in ``adversarial_wiki.errors``; ``_library_errors`` maps those
to Click exceptions with the messages the CLI has always shown.
"""

import logging
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import click
from dotenv import load_dotenv

from adversarial_wiki.compiler import compile_wiki
from adversarial_wiki.console import ConsoleReporter
from adversarial_wiki.debate import run_debate
from adversarial_wiki.errors import InvalidTopicName, WikiError
from adversarial_wiki.lint import run_lint
from adversarial_wiki.locking import topic_lock
from adversarial_wiki.research import run_research
from adversarial_wiki.sources import read_sources_from_dir
from adversarial_wiki.utils import (
    TOPICS_DIR_ENV_VAR,
    get_topic_dir,
    init_topic_dirs,
    require_compiled_wikis,
    require_topic_dir,
)

load_dotenv()


@contextmanager
def _library_errors() -> Iterator[None]:
    """Translate library exceptions into Click errors for the terminal.

    ``InvalidTopicName`` becomes a ``BadParameter`` on ``--topic`` (exit
    code 2), every other ``WikiError`` a ``ClickException`` (exit code 1),
    both carrying the library's message unchanged.
    """
    try:
        yield
    except InvalidTopicName as e:
        raise click.BadParameter(str(e), param_hint="'--topic'") from e
    except WikiError as e:
        raise click.ClickException(str(e)) from e


_topics_dir_option = click.option(
    "--topics-dir",
    type=click.Path(file_okay=False, path_type=Path),
    default=None,
    help=(
        "Directory that holds topic folders. Defaults to "
        f"${TOPICS_DIR_ENV_VAR} if set, otherwise ./topics."
    ),
)


def _setup_logging(verbosity: int) -> None:
    """Initialize process-wide logging for the CLI.

    Args:
        verbosity: Count of ``-v`` flags (0=WARNING, 1=INFO, >=2=DEBUG).
    """
    level = logging.WARNING if verbosity <= 0 else (
        logging.INFO if verbosity == 1 else logging.DEBUG
    )
    logging.basicConfig(
        level=level,
        format="%(levelname).1s %(asctime)s %(name)s: %(message)s",
        datefmt="%H:%M:%S",
    )


@click.group()
@click.option("-v", "verbosity", count=True, help="Increase logging verbosity (use -vv for debug).")
def cli(verbosity: int):
    """Adversarial Wiki — two opposing knowledge bases that debate each other."""
    _setup_logging(verbosity)


@cli.command()
@click.option("--topic", required=True, help="Topic name (used as folder name).")
@click.option("--manual", "mode", flag_value="manual", help="Compile from files in raw/pro and raw/con.")
@click.option("--auto", "mode", flag_value="auto", help="Autonomously research and compile wikis.")
@click.option("--pro", "pro_stance", default=None, help="Custom pro stance description (auto mode only).")
@click.option("--con", "con_stance", default=None, help="Custom con stance description (auto mode only).")
@_topics_dir_option
def compile(topic, mode, pro_stance, con_stance, topics_dir):
    """Compile two opposing wikis for a topic."""
    if not mode:
        raise click.UsageError("Specify either --manual or --auto.")

    reporter = ConsoleReporter()
    with _library_errors():
        topic_dir = init_topic_dirs(topic, mode, topics_dir)
    click.echo(f"Initialized topic directory: {topic_dir}")

    # The lock is held for the whole compile (both sides, and source
    # fetching) so a second compile of this topic, from the CLI or the app,
    # fails fast.
    with _library_errors(), topic_lock(topic_dir, reporter=reporter):
        _compile(topic, mode, pro_stance, con_stance, topic_dir, reporter)


def _compile(topic, mode, pro_stance, con_stance, topic_dir, reporter):
    """Body of ``compile`` after the topic directory exists."""
    if mode == "manual":
        pro_raw = topic_dir / "raw" / "pro"
        con_raw = topic_dir / "raw" / "con"

        pro_sources = read_sources_from_dir(pro_raw, reporter=reporter)
        con_sources = read_sources_from_dir(con_raw, reporter=reporter)

        if not pro_sources and not con_sources:
            click.echo(f"No source files found. Add files to:\n  {pro_raw}\n  {con_raw}")
            return

        click.echo(f"Compiling wiki from {len(pro_sources)} pro source(s) and {len(con_sources)} con source(s)...")
        if pro_sources:
            compile_wiki(topic, "pro", pro_sources, topic_dir, reporter=reporter)
        else:
            click.echo(f"Skipping pro wiki: no source files found in {pro_raw}")

        if con_sources:
            compile_wiki(topic, "con", con_sources, topic_dir, reporter=reporter)
        else:
            click.echo(f"Skipping con wiki: no source files found in {con_raw}")

    elif mode == "auto":
        click.echo(f"Running auto research for topic: {topic}")
        run_research(topic, pro_stance, con_stance, topic_dir, reporter=reporter)

    click.echo("Done.")


@cli.command()
@click.option("--topic", required=True, help="Topic name.")
@click.option("--question", required=True, help="Question to debate.")
@_topics_dir_option
def debate(topic, question, topics_dir):
    """Ask a question and get a structured debate with hidden assumption surfacing."""
    with _library_errors():
        topic_dir = get_topic_dir(topic, topics_dir)
        require_compiled_wikis(topic, topic_dir)
        run_debate(topic, question, topic_dir, reporter=ConsoleReporter())


@cli.command()
@click.option("--topic", required=True, help="Topic name.")
@_topics_dir_option
def lint(topic, topics_dir):
    """Run health checks on the compiled wikis for a topic."""
    with _library_errors():
        topic_dir = require_topic_dir(topic, topics_dir)

    try:
        passed = run_lint(topic, topic_dir, reporter=ConsoleReporter())
    except NotImplementedError:
        raise click.ClickException("The lint command is not implemented yet (coming in Stage 6).")
    raise SystemExit(0 if passed else 1)


@cli.command()
@click.option(
    "--stdio", is_flag=True,
    help="Speak newline-delimited JSON on stdin and stdout (the only transport).",
)
@click.pass_context
def serve(ctx, stdio):
    """Run the desktop app's helper process (see docs/sidecar-protocol.md)."""
    if not stdio:
        raise click.UsageError("Specify --stdio; it is the only supported transport.")
    from adversarial_wiki import server

    raise SystemExit(server.run(verbosity=ctx.find_root().params.get("verbosity", 0)))
