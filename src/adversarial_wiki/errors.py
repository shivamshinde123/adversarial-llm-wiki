"""Typed exceptions raised by the adversarial_wiki library.

Library modules raise these instead of CLI-specific exceptions so that any
front end (the Click CLI, the desktop helper process) can decide how to
present them. The CLI maps each one to a ``click.ClickException`` (or
``click.BadParameter`` for topic names) with the same message it printed
before these types existed.
"""

from __future__ import annotations


class WikiError(Exception):
    """Base class for every error the library raises on purpose."""


class MissingApiKey(WikiError):
    """No Anthropic API key was configured or found in the environment."""


class Cancelled(WikiError):
    """The caller's cancel token was set; the job stopped at a checkpoint."""

    def __init__(self, message: str = "Cancelled.") -> None:
        super().__init__(message)


class LLMError(WikiError):
    """The Anthropic API call failed or returned no usable text."""


class TopicNotFound(WikiError):
    """The requested topic directory does not exist."""


class WikiNotCompiled(WikiError):
    """The topic exists but one or both wikis have not been compiled yet."""


class InvalidTopicName(WikiError, ValueError):
    """A topic name is unsafe or not portable as a directory name.

    Subclasses ``ValueError`` so callers that caught ``ValueError`` from
    topic validation before this type existed keep working.
    """
