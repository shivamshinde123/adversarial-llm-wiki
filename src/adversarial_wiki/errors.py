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
    """No usable OpenRouter API key was configured or found in the environment."""


class Cancelled(WikiError):
    """The caller's cancel token was set; the job stopped at a checkpoint."""

    def __init__(self, message: str = "Cancelled.") -> None:
        super().__init__(message)


class LLMError(WikiError):
    """The OpenRouter request failed or returned no usable text.

    The message is always a fixed, plain sentence; it never carries upstream
    error text. The attributes let a front end classify the failure:

    Attributes:
        kind: ``"auth"`` (the key was rejected), ``"rate_limit"`` (429),
            ``"network"`` (OpenRouter could not be reached, or the
            connection dropped) or ``"error"`` (anything else).
        status: The HTTP status, or the error code OpenRouter reported in the
            body, when there is one.
        retry_after: Seconds from a ``Retry-After`` header, when sent.
        timeout: True when a network failure was a timeout.
        error_type: OpenRouter's typed error code (``error.metadata.error_type``),
            when it sent a well-formed one.
    """

    def __init__(
        self,
        message: str,
        *,
        kind: str = "error",
        status: int | None = None,
        retry_after: int | None = None,
        timeout: bool = False,
        error_type: str | None = None,
    ) -> None:
        super().__init__(message)
        self.kind = kind
        self.status = status
        self.retry_after = retry_after
        self.timeout = timeout
        self.error_type = error_type


class TopicNotFound(WikiError):
    """The requested topic directory does not exist."""


class WikiNotCompiled(WikiError):
    """The topic exists but one or both wikis have not been compiled yet."""


class InvalidTopicName(WikiError, ValueError):
    """A topic name is unsafe or not portable as a directory name.

    Subclasses ``ValueError`` so callers that caught ``ValueError`` from
    topic validation before this type existed keep working.
    """


class TopicLocked(WikiError):
    """Another process is compiling the same topic right now."""


class WikiSwapError(WikiError):
    """A freshly compiled wiki could not replace the previous one.

    The previous wiki is left in place; the message says which directory
    holds the new build and what to close before trying again.
    """


class DebateNotFound(WikiError):
    """No debate with the requested id exists for the topic."""


class DebateStateError(WikiError):
    """A debate cannot take another round (no state, finished, bad input)."""
