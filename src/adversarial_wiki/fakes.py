"""Fake model and web access for smoke tests of the packaged desktop app.

``python -m adversarial_wiki.server --fake`` calls :func:`install` before it
serves. The real server, core library and ``llm.call`` then run unchanged,
but nothing leaves the machine:

- ``anthropic.Anthropic`` is replaced by a client whose ``messages.stream``
  returns canned text chosen by the system prompt, and whose
  ``models.list`` (used by ``key.check``) returns an empty page. No request
  is sent, so any well-formed key given to ``configure`` works and nothing is
  billed.
- ``ddgs.DDGS`` returns one made-up ``https://example.test/...`` result per
  query, and ``trafilatura.fetch_url`` / ``extract`` return canned text
  without opening a connection.

Fake mode is off unless ``--fake`` is passed. The desktop app passes it only
in its CI-gated helper smoke test (see ``desktop/SECURITY.md``); a normal
launch never does. The contract tests in ``tests/`` use the richer fakes in
``tests/sidecar_fakes.py``, which build on :func:`respond`.
"""

from __future__ import annotations

import logging
import time
import zlib
from types import SimpleNamespace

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


class FakeStream:
    """Stands in for the SDK's message stream; yields ten ticks over ``delay`` seconds."""

    def __init__(self, text: str, delay: float) -> None:
        self._text = text
        self._delay = delay

    def __enter__(self) -> FakeStream:
        return self

    def __exit__(self, *exc: object) -> bool:
        return False

    def __iter__(self):
        steps = 10
        for _ in range(steps):
            time.sleep(self._delay / steps)
            yield SimpleNamespace(type="ping")

    def get_final_message(self) -> SimpleNamespace:
        return SimpleNamespace(
            content=[SimpleNamespace(type="text", text=self._text)], stop_reason="end_turn",
        )


def search_results(query: str) -> list[dict]:
    """One deterministic, non-routable result per query."""
    slug = zlib.crc32(query.encode("utf-8")) % 1000
    return [{"href": f"https://example.test/{slug}", "title": query, "body": "snippet"}]


def install(delay: float = 0.0) -> None:
    """Replace the Anthropic client, web search and page fetch with fakes.

    Args:
        delay: Seconds each fake model call takes, streamed in ten steps so a
            cancel can land mid-call. Clamped to 0..``MAX_DELAY_SECONDS``.
    """
    import anthropic
    import ddgs

    from adversarial_wiki.sources import import_trafilatura

    trafilatura = import_trafilatura()
    delay = min(max(float(delay), 0.0), MAX_DELAY_SECONDS)

    class FakeMessages:
        def stream(self, *, model, max_tokens, system, messages, **_kwargs):
            return FakeStream(respond(system, messages[0]["content"]), delay)

    class FakeModels:
        def list(self, **_kwargs: object) -> SimpleNamespace:
            return SimpleNamespace(data=[])

    class FakeAnthropic:
        def __init__(self, *, api_key: str, **_kwargs: object) -> None:
            self.messages = FakeMessages()
            self.models = FakeModels()

        def with_options(self, **_kwargs: object) -> FakeAnthropic:
            return self

    class FakeDDGS:
        def __init__(self, *_args: object, **_kwargs: object) -> None:
            pass

        def __enter__(self) -> FakeDDGS:
            return self

        def __exit__(self, *exc: object) -> bool:
            return False

        def text(self, query: str, max_results: int = 5, **_kwargs: object) -> list[dict]:
            return search_results(query)

    anthropic.Anthropic = FakeAnthropic  # type: ignore[misc]
    ddgs.DDGS = FakeDDGS  # type: ignore[misc]
    trafilatura.fetch_url = lambda url, *a, **k: f"<html><body>{url}</body></html>"
    trafilatura.extract = lambda html, *a, **k: f"Fetched text from {html[12:60]}"
    logger.warning("FAKE MODE: model calls, web search and page fetches are simulated")
