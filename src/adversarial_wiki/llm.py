"""LLM client: OpenRouter's Chat Completions API over the standard library.

OpenRouter is the only model provider. This module exposes a minimal
``call()`` helper and ``check_key()``; it does not configure global logging
(the CLI sets verbosity).

Configuration (highest priority first):

- API key: ``configure(api_key=...)``, then the ``OPENROUTER_API_KEY``
  environment variable. Anthropic keys (``sk-ant-...``) are refused before
  any request is made: they no longer work.
- Model: the ``model`` argument of ``call()``, then ``configure(model=...)``,
  then the ``ADVERSARIAL_WIKI_MODEL`` environment variable, then
  ``DEFAULT_MODEL``. Model ids are OpenRouter catalog ids such as
  ``anthropic/claude-opus-4.6``.

API contract (https://openrouter.ai/docs/api_reference/overview,
https://openrouter.ai/docs/api_reference/streaming,
https://openrouter.ai/docs/api_reference/errors-and-debugging):

- ``POST {BASE_URL}/chat/completions`` with ``Authorization: Bearer <key>``
  and ``stream: true``. The reply is server-sent events: ``data:`` lines
  holding ``chat.completion.chunk`` objects whose ``choices[0].delta.content``
  carries the text, ``:``-prefixed keep-alive comments, and a final
  ``data: [DONE]``.
- Errors before the stream starts are JSON ``{"error": {"code", "message",
  "metadata"}}`` with a matching HTTP status. Errors after it starts arrive
  as a chunk with a top-level ``error`` and ``finish_reason: "error"``, with
  HTTP status 200.
- ``finish_reason`` is normalized to ``stop``, ``length``,
  ``content_filter``, ``tool_calls`` or ``error``.
- ``GET {BASE_URL}/key`` describes the key; it generates nothing and is
  free, so :func:`check_key` uses it.

The key is never logged, and no error message carries upstream error text:
every failure is reported with a fixed, plain message.
"""

from __future__ import annotations

import http.client
import json
import logging
import os
import re
import threading
import urllib.error
import urllib.request
from collections.abc import Callable
from typing import Any, Protocol

from adversarial_wiki.errors import Cancelled, LLMError, MissingApiKey
from adversarial_wiki.reporting import CancelToken, checkpoint

#: OpenRouter's API root. Fixed: the key is never sent anywhere else.
BASE_URL = "https://openrouter.ai/api/v1"
#: Default model: Claude Opus 4.6 as listed in OpenRouter's model catalog
#: (https://openrouter.ai/api/v1/models), the model the app used before
#: the switch to OpenRouter.
DEFAULT_MODEL = "anthropic/claude-opus-4.6"
#: Backwards-compatible alias for the default model.
MODEL = DEFAULT_MODEL
MODEL_ENV_VAR = "ADVERSARIAL_WIKI_MODEL"
API_KEY_ENV_VAR = "OPENROUTER_API_KEY"
#: Prefix of Anthropic API keys, which OpenRouter does not accept.
ANTHROPIC_KEY_PREFIX = "sk-ant-"
MAX_TOKENS = 8096
#: Seconds :func:`call` waits for the next bytes of a response. OpenRouter
#: sends keep-alive comments while a model works, so this only trips on a
#: connection that has really stalled.
CALL_TIMEOUT = 600.0
#: Seconds :func:`check_key` waits for OpenRouter before giving up.
KEY_CHECK_TIMEOUT = 15.0
#: Largest response body read, as a guard against a runaway stream.
MAX_RESPONSE_BYTES = 32 * 1024 * 1024
#: Largest error or key-check body read.
MAX_ERROR_BYTES = 64 * 1024

logger = logging.getLogger(__name__)

_lock = threading.Lock()
_configured_api_key: str | None = None
_configured_model: str | None = None
_ERROR_TYPE_RE = re.compile(r"[a-z_]{1,64}")
#: Raised by urllib and http.client when the connection fails or drops.
_NETWORK_ERRORS = (OSError, http.client.HTTPException)


class Response(Protocol):
    """The parts of an HTTP response this module reads (``http.client.HTTPResponse``)."""

    status: int
    headers: Any

    def readline(self, limit: int = -1) -> bytes: ...
    def read(self, amt: int | None = None) -> bytes: ...
    def close(self) -> None: ...


#: ``(request, timeout) -> response``. Raises ``urllib.error.HTTPError`` for
#: a non-2xx status and ``OSError`` (including ``urllib.error.URLError`` and
#: ``TimeoutError``) when the server cannot be reached.
Opener = Callable[[urllib.request.Request, float], Response]


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Refuse redirects, so the Authorization header never follows one elsewhere."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: ANN001, D102
        return None


_url_opener = urllib.request.build_opener(_NoRedirect())


def _default_open(request: urllib.request.Request, timeout: float) -> Response:
    return _url_opener.open(request, timeout=timeout)


_open: Opener = _default_open


def set_opener(opener: Opener | None) -> None:
    """Replace the HTTP opener (fake mode and tests); None restores the real one."""
    global _open
    _open = opener or _default_open


def configure(api_key: str | None = None, model: str | None = None) -> None:
    """Set the API key and model for later calls, overriding the environment.

    Passing None (or an empty string) for either clears that override, so
    the environment variable or default applies again.

    Args:
        api_key: OpenRouter API key supplied by the user at runtime.
        model: OpenRouter model id to use instead of
            ``ADVERSARIAL_WIKI_MODEL`` or ``DEFAULT_MODEL``.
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


def is_anthropic_key(key: str) -> bool:
    """True for an Anthropic API key, which OpenRouter does not accept."""
    return key.strip().startswith(ANTHROPIC_KEY_PREFIX)


def _resolve_api_key() -> str | None:
    if _configured_api_key:
        return _configured_api_key
    return os.environ.get(API_KEY_ENV_VAR, "").strip() or None


def _require_api_key() -> str:
    """Return the key to send.

    Raises:
        MissingApiKey: If no key is configured and ``OPENROUTER_API_KEY`` is
            unset, or the key is an Anthropic key; the CLI shows the message
            without a traceback.
    """
    api_key = _resolve_api_key()
    if not api_key:
        raise MissingApiKey(
            "OPENROUTER_API_KEY is not set. Copy .env.example to .env and add your "
            "OpenRouter key (Anthropic keys no longer work)."
        )
    if is_anthropic_key(api_key):
        raise MissingApiKey(
            "The API key is an Anthropic key (it starts with 'sk-ant-'). Anthropic keys no "
            "longer work: create an OpenRouter key at https://openrouter.ai/keys and set "
            "OPENROUTER_API_KEY."
        )
    return api_key


def _user_agent() -> str:
    from importlib import metadata

    try:
        version = metadata.version("adversarial-wiki")
    except metadata.PackageNotFoundError:  # pragma: no cover - source checkout without install
        version = "0"
    return f"adversarial-wiki/{version}"


def _request(path: str, api_key: str, body: dict | None = None) -> urllib.request.Request:
    headers = {
        "Authorization": f"Bearer {api_key}",
        "User-Agent": _user_agent(),
        "Accept": "text/event-stream, application/json" if body is not None else "application/json",
    }
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body).encode("utf-8")
    return urllib.request.Request(
        BASE_URL + path, data=data, headers=headers, method="POST" if body is not None else "GET",
    )


# ---------------------------------------------------------------------------
# Errors: fixed messages only, never upstream text
# ---------------------------------------------------------------------------

def _error_type(error: dict) -> str | None:
    metadata = error.get("metadata")
    value = metadata.get("error_type") if isinstance(metadata, dict) else None
    return value if isinstance(value, str) and _ERROR_TYPE_RE.fullmatch(value) else None


def _retry_after(headers: Any) -> int | None:
    value = headers.get("retry-after") if headers is not None else None
    if isinstance(value, str) and value.strip().isdigit():
        return int(value.strip())
    return None


def _status_error(
    status: int,
    *,
    error_type: str | None = None,
    retry_after: int | None = None,
    key_check: bool = False,
) -> LLMError:
    """Build the ``LLMError`` for an HTTP status (or an in-body error code)."""
    common: dict[str, Any] = {"status": status, "error_type": error_type}
    if status == 401 or (key_check and status == 403):
        return LLMError(
            f"OpenRouter rejected the API key ({status}). Check the key, or create a new one "
            "at https://openrouter.ai/keys.",
            kind="auth", **common,
        )
    if status == 429:
        return LLMError(
            "OpenRouter's rate limit was reached (429). Wait a minute, then try again.",
            kind="rate_limit", retry_after=retry_after, **common,
        )
    if status == 402:
        message = ("OpenRouter reports that the account or key has run out of credits (402). "
                   "Add credits or raise the key's limit, then try again.")
    elif status == 403:
        message = ("OpenRouter refused the request (403): a guardrail, moderation or the "
                   "key's permissions blocked it.")
    elif status == 404:
        message = ("OpenRouter does not know this model (404). Check the model id: it must be "
                   "an OpenRouter id such as 'anthropic/claude-opus-4.6'.")
    elif status == 400 and error_type == "context_length_exceeded":
        message = "The request is longer than the model's context window (400)."
    elif status == 400:
        message = ("OpenRouter rejected the request (400). Check that the model id is a valid "
                   "OpenRouter id such as 'anthropic/claude-opus-4.6'.")
    elif status in (408, 504):
        message = f"The model did not answer in time ({status}). Try again later."
    elif status in (502, 503):
        message = f"The model's provider is unavailable right now ({status}). Try again later."
    elif status >= 500:
        message = f"OpenRouter had a server error ({status}). Try again later."
    else:
        message = f"The OpenRouter request failed (HTTP {status})."
    return LLMError(message, **common)


def _http_error(exc: urllib.error.HTTPError, *, key_check: bool = False) -> LLMError:
    """Turn a non-2xx response into an ``LLMError``; the body is parsed, never shown."""
    error_type = None
    try:
        payload = json.loads(exc.read(MAX_ERROR_BYTES) or b"null")
    except (*_NETWORK_ERRORS, ValueError):
        payload = None
    finally:
        exc.close()
    if isinstance(payload, dict) and isinstance(payload.get("error"), dict):
        error_type = _error_type(payload["error"])
    logger.debug("OpenRouter answered HTTP %s (error_type=%s)", exc.code, error_type)
    return _status_error(
        exc.code, error_type=error_type, retry_after=_retry_after(exc.headers), key_check=key_check,
    )


def _body_error(error: object) -> LLMError:
    """An error object inside a 200 response (non-streaming body or mid-stream chunk)."""
    code = error.get("code") if isinstance(error, dict) else None
    error_type = _error_type(error) if isinstance(error, dict) else None
    logger.debug("OpenRouter reported an error in the response (code=%s, error_type=%s)",
                 code, error_type)
    if isinstance(code, int) and not isinstance(code, bool) and 400 <= code <= 599:
        return _status_error(code, error_type=error_type)
    return LLMError("The model's provider reported an error before finishing the response.",
                    error_type=error_type)


def _network_error(exc: BaseException) -> LLMError:
    reason = getattr(exc, "reason", exc)
    timeout = isinstance(exc, TimeoutError) or isinstance(reason, TimeoutError)
    logger.debug("OpenRouter could not be reached (%s, timeout=%s)", type(reason).__name__, timeout)
    if timeout:
        message = "OpenRouter did not answer in time. Check the internet connection, then try again."
    else:
        message = "Could not reach OpenRouter. Check the internet connection, then try again."
    return LLMError(message, kind="network", timeout=timeout)


# ---------------------------------------------------------------------------
# Response parsing
# ---------------------------------------------------------------------------

class _Completion:
    """Text, finish reason and usage gathered from a response."""

    def __init__(self) -> None:
        self.parts: list[str] = []
        self.finish_reason: str | None = None
        self.usage: dict | None = None
        self.done = False

    @property
    def text(self) -> str:
        return "".join(self.parts)

    def add(self, obj: object, *, streaming: bool) -> None:
        """Merge one chunk (or a whole non-streaming body); raise on an error payload."""
        if not isinstance(obj, dict):
            logger.debug("ignoring a response object that is not a JSON object")
            return
        if obj.get("error") is not None:
            raise _body_error(obj["error"])
        usage = obj.get("usage")
        if isinstance(usage, dict):
            self.usage = usage
        choices = obj.get("choices")
        if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
            return
        choice = choices[0]
        if choice.get("error") is not None:
            raise _body_error(choice["error"])
        part = choice.get("delta" if streaming else "message")
        content = part.get("content") if isinstance(part, dict) else None
        if isinstance(content, str) and content:
            self.parts.append(content)
        finish_reason = choice.get("finish_reason")
        if isinstance(finish_reason, str) and finish_reason:
            self.finish_reason = finish_reason


def _read_stream(response: Response, completion: _Completion, cancel: CancelToken | None) -> None:
    """Parse server-sent events into ``completion`` until ``[DONE]`` or the end of the body."""
    data_lines: list[str] = []
    total = 0
    while True:
        if cancel is not None and cancel.cancelled:
            raise Cancelled()
        raw = response.readline(MAX_RESPONSE_BYTES)
        if not raw:
            break
        total += len(raw)
        if total > MAX_RESPONSE_BYTES:
            raise LLMError("The model's response was too large to read.")
        line = raw.decode("utf-8", errors="replace").rstrip("\r\n")
        if line.startswith(":"):
            continue  # keep-alive comment, e.g. ": OPENROUTER PROCESSING"
        if line.startswith("data:"):
            data_lines.append(line[5:].removeprefix(" "))
            continue
        if line or not data_lines:
            continue  # another field (event:, id:) or a blank line with no data
        data, data_lines = "\n".join(data_lines), []
        if _dispatch(data, completion):
            return
    if data_lines:
        _dispatch("\n".join(data_lines), completion)


def _dispatch(data: str, completion: _Completion) -> bool:
    """Handle one event's data; return True at ``[DONE]``."""
    if data == "[DONE]":
        completion.done = True
        return True
    try:
        obj = json.loads(data)
    except ValueError:
        logger.debug("ignoring a stream event that is not JSON")
        return False
    completion.add(obj, streaming=True)
    return False


def _finish(completion: _Completion, *, max_tokens: int) -> str:
    """Return the text, or raise the error its finish reason or emptiness calls for."""
    usage = completion.usage
    if usage is not None:
        logger.debug(
            "LLM usage prompt_tokens=%s completion_tokens=%s",
            usage.get("prompt_tokens"), usage.get("completion_tokens"),
        )
    reason = completion.finish_reason
    text = completion.text
    if reason == "error":
        raise LLMError("The model's provider reported an error before finishing the response.")
    if reason is None and not completion.done:
        raise LLMError(
            "The connection to OpenRouter closed before the response finished. Try again.",
            kind="network",
        )
    if not text:
        if reason == "length":
            raise LLMError(
                f"The model used its whole output budget (max_tokens={max_tokens}) without "
                "returning any text."
            )
        if reason == "content_filter":
            raise LLMError("The model's response was withheld by a content filter.")
        raise LLMError(f"OpenRouter returned no text (finish_reason={reason}).")
    if reason == "length":
        logger.warning(
            "The model's response was cut off at max_tokens=%d; the result may be incomplete.",
            max_tokens,
        )
    elif reason == "content_filter":
        logger.warning(
            "A content filter cut the model's response short; the result may be incomplete."
        )
    return text


# ---------------------------------------------------------------------------
# Public calls
# ---------------------------------------------------------------------------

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
        model: OpenRouter model id for this call; defaults to :func:`get_model`.
        cancel: Checked before the request and while the response streams;
            closing the stream stops generation at providers that support it.

    Returns:
        The streamed text content joined in order. Reasoning text, if a model
        sends any, is not included. A response cut off at ``max_tokens`` is
        returned with a warning in the log.

    Raises:
        MissingApiKey: If no usable API key is available.
        Cancelled: If ``cancel`` is set before or during the request.
        LLMError: If the request fails, the provider reports an error, or the
            response holds no text. ``kind`` is ``"auth"``, ``"rate_limit"``,
            ``"network"`` or ``"error"``.
    """
    checkpoint(cancel)
    model = model or get_model()
    logger.debug(
        "LLM call model=%s max_tokens=%s system_len=%d user_len=%d",
        model, max_tokens, len(system or ""), len(user or ""),
    )
    api_key = _require_api_key()
    messages = []
    if system:
        messages.append({"role": "system", "content": system})
    messages.append({"role": "user", "content": user})
    request = _request("/chat/completions", api_key, {
        "model": model,
        "max_tokens": max_tokens,
        "stream": True,
        "messages": messages,
    })
    completion = _Completion()
    try:
        response = _open(request, CALL_TIMEOUT)
    except urllib.error.HTTPError as exc:
        raise _http_error(exc) from None
    except _NETWORK_ERRORS as exc:
        raise _network_error(exc) from None
    try:
        content_type = (response.headers.get("content-type") or "").lower()
        if "text/event-stream" in content_type:
            _read_stream(response, completion, cancel)
        else:
            # A JSON body on a 200: an error, or a provider that did not stream.
            body = response.read(MAX_RESPONSE_BYTES + 1)
            if len(body) > MAX_RESPONSE_BYTES:
                raise LLMError("The model's response was too large to read.")
            try:
                obj = json.loads(body)
            except ValueError:
                raise LLMError("OpenRouter sent a response that could not be read.") from None
            completion.add(obj, streaming=False)
            completion.done = True
    except _NETWORK_ERRORS as exc:  # the connection dropped or stalled mid-response
        raise _network_error(exc) from None
    finally:
        response.close()
    text = _finish(completion, max_tokens=max_tokens)
    logger.debug("LLM response chars=%d finish_reason=%s", len(text), completion.finish_reason)
    return text


def check_key(timeout: float = KEY_CHECK_TIMEOUT) -> None:
    """Check the API key with ``GET /key``, which generates nothing and costs nothing.

    The request is not retried, so a bad key or a dead connection is reported
    quickly.

    Raises:
        MissingApiKey: If no usable API key is available.
        LLMError: If OpenRouter rejects the key (``kind="auth"`` for 401 and
            403), rate-limits it, cannot be reached, or answers with something
            that is not key information.
    """
    api_key = _require_api_key()
    request = _request("/key", api_key)
    try:
        response = _open(request, timeout)
    except urllib.error.HTTPError as exc:
        raise _http_error(exc, key_check=True) from None
    except _NETWORK_ERRORS as exc:
        raise _network_error(exc) from None
    try:
        body = response.read(MAX_ERROR_BYTES + 1)
    except _NETWORK_ERRORS as exc:
        raise _network_error(exc) from None
    finally:
        response.close()
    try:
        payload = json.loads(body)
    except ValueError:
        payload = None
    if not isinstance(payload, dict) or not isinstance(payload.get("data"), dict):
        raise LLMError("OpenRouter sent an unexpected answer to the key check.")
    logger.debug("API key check passed")
