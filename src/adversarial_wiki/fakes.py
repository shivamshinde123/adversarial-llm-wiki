"""Fake model and web access for smoke tests of the packaged desktop app.

``python -m adversarial_wiki.server --fake`` calls :func:`install` before it
serves. The real server, core library and ``llm.call`` then run unchanged,
but nothing leaves the machine:

- ``llm``'s HTTP opener is replaced (``llm.set_opener``) by one that answers
  ``POST /chat/completions`` with a canned OpenRouter event stream chosen by
  the system prompt, and ``GET /key`` (used by ``key.check``) with canned key
  information. The real request building and stream parsing still run, but
  no connection is opened, so any well-formed key given to ``configure``
  works and nothing is billed.
- ``ddgs.DDGS`` returns one made-up ``https://example.test/...`` result per
  query, and ``trafilatura.fetch_url`` / ``extract`` return canned text
  without opening a connection.

Fake mode is off unless ``--fake`` is passed. The desktop app passes it only
in its CI-gated helper smoke test (see ``desktop/SECURITY.md``); a normal
launch never does. The contract tests in ``tests/`` use the richer fakes in
``tests/sidecar_fakes.py``, which build on :func:`respond`.
"""

from __future__ import annotations

import io
import json
import logging
import time
import urllib.error
import zlib
from email.message import Message

logger = logging.getLogger("adversarial_wiki.fakes")

ARTICLE = "# {title}\n\nA fake article about {title}. See [[alpha-concept]].\n"
ASSUMPTIONS = (
    "### Wiki A assumes:\nGrowth matters most.\n\n"
    "### Wiki B assumes:\nRisk matters most.\n\n"
    "## Before You Decide, Answer These\n"
    "1. What is your horizon?\n2. What is your budget?\n3. Who is affected?"
)
FOLLOWUPS = "1. Deeper one?\n2. Deeper two?\n3. Deeper three?"

#: Upper bound for ``delay``, so a typo cannot hang a smoke test for hours.
MAX_DELAY_SECONDS = 60.0


def respond(system: str, user: str) -> str:
    """Return canned model output for a prompt, chosen by its system text."""
    if "knowledge base architect" in system:
        return '["Alpha Concept", "Beta Concept"]'
    if "web search queries" in system:
        return '["fake query one", "fake query two"]'
    if "factual contradictions" in system:
        return "[]"
    if "retrieval assistant" in system:
        return '["alpha-concept"]'
    if "arguing the pro" in system:
        return "Pro argues from [[alpha-concept]]."
    if "arguing the con" in system:
        return "Con argues from [[alpha-concept]]."
    if "examining a structured debate" in system:
        return ASSUMPTIONS
    if "deepening a structured debate" in system:
        return FOLLOWUPS
    title = "Concept"
    for line in user.splitlines():
        if line.lower().startswith("concept to write about:"):
            title = line.split(":", 1)[1].strip() or title
            break
    return ARTICLE.format(title=title)


def chunk(content: str = "", finish_reason: str | None = None, **extra: object) -> dict:
    """One OpenRouter ``chat.completion.chunk`` carrying ``content``."""
    return {
        "id": "gen-fake",
        "object": "chat.completion.chunk",
        "created": 0,
        "model": "fake",
        "choices": [{
            "index": 0,
            "delta": {"role": "assistant", "content": content},
            "finish_reason": finish_reason,
            "native_finish_reason": finish_reason,
        }],
        **extra,
    }


def sse(events: list[object], *, done: bool = True) -> bytes:
    """Encode events as an OpenRouter server-sent event stream.

    A ``str`` event is sent as-is (a comment or raw data line); anything else
    is sent as ``data: <json>``. A ``[DONE]`` marker ends the stream unless
    ``done`` is false.
    """
    lines = []
    for event in events:
        lines.append(event if isinstance(event, str) else f"data: {json.dumps(event)}\n\n")
    if done:
        lines.append("data: [DONE]\n\n")
    return "".join(lines).encode("utf-8")


def completion_stream(text: str, finish_reason: str = "stop") -> bytes:
    """A whole successful stream for ``text``: keep-alive, text, finish, usage chunk."""
    usage = {"prompt_tokens": 5, "completion_tokens": 7, "total_tokens": 12}
    return sse([
        ": OPENROUTER PROCESSING\n\n",
        chunk(text),
        chunk("", finish_reason),
        chunk("", finish_reason, usage=usage),
    ])


#: Body of a successful ``GET /key``; the fields follow OpenRouter's documented shape.
KEY_INFO = {"data": {"label": "fake", "limit": None, "usage": 0, "is_free_tier": False}}


def _headers(content_type: str, extra: dict[str, str] | None = None) -> Message:
    headers = Message()
    headers["Content-Type"] = content_type
    for name, value in (extra or {}).items():
        headers[name] = value
    return headers


class FakeResponse:
    """Stands in for ``http.client.HTTPResponse``; streams its body in ten steps over ``delay``."""

    def __init__(self, body: bytes, content_type: str, *, delay: float = 0.0, status: int = 200,
                 headers: dict[str, str] | None = None) -> None:
        self.status = status
        self.headers = _headers(content_type, headers)
        self._lines = io.BytesIO(body).readlines()
        self._pause = delay / max(len(self._lines), 1)
        self._body = io.BytesIO(body)
        self.closed = False

    def readline(self, limit: int = -1) -> bytes:
        if not self._lines or self.closed:
            return b""
        time.sleep(self._pause)
        return self._lines.pop(0)

    def read(self, amt: int | None = None) -> bytes:
        return self._body.read(amt)

    def close(self) -> None:
        self.closed = True


def http_error(url: str, status: int, body: object, headers: dict[str, str] | None = None
               ) -> urllib.error.HTTPError:
    """The ``HTTPError`` urllib raises for a non-2xx answer with a JSON ``body``."""
    return urllib.error.HTTPError(
        url, status, "fake", _headers("application/json", headers),
        io.BytesIO(json.dumps(body).encode("utf-8")),
    )


def prompt_of(request) -> tuple[str, str]:
    """The (system, user) texts of a chat completion request built by ``llm.call``."""
    body = json.loads(request.data)
    system = user = ""
    for message in body.get("messages", []):
        if message.get("role") == "system":
            system = message.get("content", "")
        elif message.get("role") == "user":
            user = message.get("content", "")
    return system, user


def search_results(query: str) -> list[dict]:
    """One deterministic, non-routable result per query."""
    slug = zlib.crc32(query.encode("utf-8")) % 1000
    return [{"href": f"https://example.test/{slug}", "title": query, "body": "snippet"}]


def install(delay: float = 0.0) -> None:
    """Replace the OpenRouter opener, web search and page fetch with fakes.

    Args:
        delay: Seconds each fake model call takes, streamed in ten steps so a
            cancel can land mid-call. Clamped to 0..``MAX_DELAY_SECONDS``.
    """
    import ddgs

    from adversarial_wiki import llm
    from adversarial_wiki.sources import import_trafilatura

    trafilatura = import_trafilatura()
    delay = min(max(float(delay), 0.0), MAX_DELAY_SECONDS)

    def fake_open(request, timeout: float) -> FakeResponse:
        if request.get_method() == "GET" and request.full_url.endswith("/key"):
            return FakeResponse(json.dumps(KEY_INFO).encode("utf-8"), "application/json")
        system, user = prompt_of(request)
        return FakeResponse(completion_stream(respond(system, user)), "text/event-stream",
                            delay=delay)

    class FakeDDGS:
        def __init__(self, *_args: object, **_kwargs: object) -> None:
            pass

        def __enter__(self) -> FakeDDGS:
            return self

        def __exit__(self, *exc: object) -> bool:
            return False

        def text(self, query: str, max_results: int = 5, **_kwargs: object) -> list[dict]:
            return search_results(query)

    llm.set_opener(fake_open)
    ddgs.DDGS = FakeDDGS  # type: ignore[misc]
    trafilatura.fetch_url = lambda url, *a, **k: f"<html><body>{url}</body></html>"
    trafilatura.extract = lambda html, *a, **k: f"Fetched text from {html[12:60]}"
    logger.warning("FAKE MODE: model calls, web search and page fetches are simulated")
