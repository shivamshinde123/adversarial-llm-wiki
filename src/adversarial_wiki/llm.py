"""LLM client wrapper.

Centralizes interaction with Anthropic and exposes a minimal `call()` helper.
This module does not configure global logging; the CLI sets verbosity.

Configuration (highest priority first):

- API key: ``configure(api_key=...)``, then the ``ANTHROPIC_API_KEY``
  environment variable.
- Model: the ``model`` argument of ``call()``, then ``configure(model=...)``,
  then the ``ADVERSARIAL_WIKI_MODEL`` environment variable, then
  ``DEFAULT_MODEL``.

The key is never logged.
"""

from __future__ import annotations

import logging
import os
import threading

import anthropic

from adversarial_wiki.errors import Cancelled, LLMError, MissingApiKey
from adversarial_wiki.reporting import CancelToken, checkpoint

DEFAULT_MODEL = "claude-opus-4-6"
#: Backwards-compatible alias for the default model.
MODEL = DEFAULT_MODEL
MODEL_ENV_VAR = "ADVERSARIAL_WIKI_MODEL"
API_KEY_ENV_VAR = "ANTHROPIC_API_KEY"
MAX_TOKENS = 8096
#: Seconds :func:`check_key` waits for Anthropic before giving up.
KEY_CHECK_TIMEOUT = 15.0

logger = logging.getLogger(__name__)

_lock = threading.Lock()
_client: anthropic.Anthropic | None = None
_client_key: str | None = None
_configured_api_key: str | None = None
_configured_model: str | None = None


def configure(api_key: str | None = None, model: str | None = None) -> None:
    """Set the API key and model for later calls, overriding the environment.

    Passing None (or an empty string) for either clears that override, so
    the environment variable or default applies again.

    Args:
        api_key: Anthropic API key supplied by the user at runtime.
        model: Model ID to use instead of ``ADVERSARIAL_WIKI_MODEL`` or
            ``DEFAULT_MODEL``.
    """
    global _configured_api_key, _configured_model
    with _lock:
        _configured_api_key = (api_key or "").strip() or None
        _configured_model = (model or "").strip() or None
    logger.debug("LLM configured (api_key set=%s, model=%s)",
                 _configured_api_key is not None, _configured_model)


def get_model() -> str:
    """Return the model ID used when ``call()`` gets no explicit model."""
    if _configured_model:
        return _configured_model
    return os.environ.get(MODEL_ENV_VAR, "").strip() or DEFAULT_MODEL


def _resolve_api_key() -> str | None:
    if _configured_api_key:
        return _configured_api_key
    return os.environ.get(API_KEY_ENV_VAR, "").strip() or None


def get_client() -> anthropic.Anthropic:
    """Return a cached Anthropic client for the current API key.

    The client is rebuilt when the configured or environment key changes.

    Raises:
        MissingApiKey: If no key is configured and ``ANTHROPIC_API_KEY`` is
            unset; the CLI shows its message without a traceback.
    """
    global _client, _client_key
    api_key = _resolve_api_key()
    if not api_key:
        raise MissingApiKey(
            "ANTHROPIC_API_KEY is not set. Copy .env.example to .env and add your key."
        )
    with _lock:
        if _client is None or _client_key != api_key:
            logger.debug("Initializing Anthropic client")
            _client = anthropic.Anthropic(api_key=api_key)
            _client_key = api_key
        return _client


def call(
    system: str,
    user: str,
    max_tokens: int = MAX_TOKENS,
    *,
    model: str | None = None,
    cancel: CancelToken | None = None,
) -> str:
    """Make a single streamed LLM call and return the response text.

    Args:
        system: System prompt string.
        user: User content string.
        max_tokens: Max tokens for the response.
        model: Model ID for this call; defaults to :func:`get_model`.
        cancel: Checked before the request and while the response streams.

    Returns:
        All text blocks of the response joined in order. Non-text blocks
        (for example thinking blocks) are skipped.

    Raises:
        MissingApiKey: If no API key is available.
        Cancelled: If ``cancel`` is set before or during the request.
        LLMError: If the API request fails or the response has no text block.
    """
    checkpoint(cancel)
    model = model or get_model()
    logger.debug(
        "LLM call model=%s max_tokens=%s system_len=%d user_len=%d",
        model, max_tokens, len(system or ""), len(user or ""),
    )
    client = get_client()
    try:
        with client.messages.stream(
            model=model,
            max_tokens=max_tokens,
            system=system,
            messages=[{"role": "user", "content": user}],
        ) as stream:
            if cancel is not None:
                for _event in stream:
                    if cancel.cancelled:
                        raise Cancelled()
            message = stream.get_final_message()
    except anthropic.APIError as e:
        raise LLMError(f"Anthropic API request failed: {e}") from e

    # Join every text block; skip thinking and any other non-text blocks.
    text_blocks: list[str] = [
        getattr(block, "text", "") for block in message.content
        if getattr(block, "type", None) == "text"
    ]
    if not text_blocks:
        raise LLMError(
            f"Anthropic API returned no text (stop_reason={message.stop_reason})."
        )
    text = "".join(text_blocks)
    logger.debug("LLM response chars=%d blocks=%d", len(text), len(message.content))
    return text


def check_key(timeout: float = KEY_CHECK_TIMEOUT) -> None:
    """Check the configured API key with one cheap request (list one model).

    No tokens are generated and nothing is billed. The request is not
    retried, so a bad key or a dead connection is reported quickly.

    Raises:
        MissingApiKey: If no API key is available.
        LLMError: If Anthropic rejects the key or cannot be reached; the
            ``anthropic`` exception is the ``__cause__``.
    """
    client = get_client()
    try:
        client.with_options(timeout=timeout, max_retries=0).models.list(limit=1)
    except anthropic.APIError as e:
        raise LLMError(f"Anthropic API request failed: {e}") from e
    logger.debug("API key check passed")
