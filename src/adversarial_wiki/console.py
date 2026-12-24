"""Console front end for library events (CLI layer).

``ConsoleReporter`` turns ``Reporter`` events back into the exact lines the
CLI printed before the library was decoupled from Click:

- ``stage``   -> ``"  [side] message"`` (or ``"  message"``) on stdout
- ``warning`` -> ``"  [side] Warning: message"`` (or ``"  Warning: ..."``) on stderr
- ``log``     -> ``message`` verbatim on stdout
- ``progress``-> nothing (the CLI never printed progress counters)

It also provides ``ask`` for the interactive clarifying-questions loop.
This is the only module besides ``cli.py`` that imports Click.
"""

from __future__ import annotations

import click


def _prefix(side: str | None) -> str:
    return f"  [{side}] " if side else "  "


class ConsoleReporter:
    """Reporter that prints to the terminal and prompts on stdin."""

    def stage(self, name: str, message: str, *, side: str | None = None) -> None:
        click.echo(f"{_prefix(side)}{message}")

    def progress(self, name: str, current: int, total: int, *, side: str | None = None) -> None:
        pass

    def warning(self, message: str, *, side: str | None = None) -> None:
        click.echo(f"{_prefix(side)}Warning: {message}", err=True)

    def log(self, message: str) -> None:
        click.echo(message)

    def ask(self, message: str, default: str) -> str:
        """Prompt for a free-text answer, as the debate loop always has."""
        return click.prompt(f"\n{message}", default=default, prompt_suffix="\n> ")
