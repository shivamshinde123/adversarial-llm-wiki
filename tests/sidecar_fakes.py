"""Run the helper server with a fake Anthropic client, web search and fetch.

Contract tests start this file as a subprocess (``python -I sidecar_fakes.py``)
and drive the real server over its pipes. Nothing here touches the network:

- ``anthropic.Anthropic`` is replaced by a client whose ``messages.stream``
  answers from canned text chosen by the system prompt, so the real
  ``llm.call`` (key handling, streaming, cancellation, error wrapping) runs.
  Its ``models.list`` (used by ``key.check``) fails the same way as
  ``messages.stream`` in each ``FAKE_LLM_MODE``.
- ``ddgs.DDGS`` and ``trafilatura.fetch_url`` / ``extract`` return canned
  results.

Behaviour is chosen with environment variables:

``FAKE_LLM_MODE``
    ``ok`` (default), ``auth`` (401 whose message contains the key),
    ``rate`` (429 with retry-after 7), ``network`` (connection error whose
    message contains the key), ``timeout`` (request timed out) or ``server``
    (500 whose message contains the key, which reaches the client as an
    ``llm_error`` message).
``FAKE_LLM_DELAY``
    Seconds each LLM call takes (streamed in small steps, so a cancel lands
    mid-call too). Default 0.
``FAKE_SEARCH``
    ``results`` (default) or ``empty`` (every query returns nothing).
``FAKE_STRAY_OUTPUT``
    ``1`` makes every LLM call ``print()`` a line containing the API key and
    write straight to file descriptor 1, to prove neither reaches the
    protocol stream and the key is redacted from the log.
``FAKE_RECORD``
    Path of a file that gets one JSON line per LLM call: the model and the
    SHA-256 of the API key the client was built with. ``models.list`` calls
    record their parameters and client options instead of the model.
"""

from __future__ import annotations

import hashlib
import json
import os
import sys
import time
from types import SimpleNamespace

from adversarial_wiki.fakes import respond as _respond  # canned answers shared with --fake


def _record(entry: dict) -> None:
    path = os.environ.get("FAKE_RECORD")
    if path:
        with open(path, "a", encoding="utf-8") as f:
            f.write(json.dumps(entry) + "\n")


def install() -> None:
    import anthropic
    import ddgs

    try:  # anthropic>=2 is built on httpx2; older releases use httpx
        import httpx2 as httpx
    except ImportError:  # pragma: no cover
        import httpx

    from adversarial_wiki.sources import import_trafilatura

    trafilatura = import_trafilatura()
    mode = os.environ.get("FAKE_LLM_MODE", "ok")
    delay = float(os.environ.get("FAKE_LLM_DELAY", "0"))
    stray = os.environ.get("FAKE_STRAY_OUTPUT") == "1"
    request = httpx.Request("POST", "https://api.anthropic.com/v1/messages")

    class FakeStream:
        def __init__(self, text: str) -> None:
            self._text = text

        def __enter__(self) -> FakeStream:
            return self

        def __exit__(self, *exc: object) -> bool:
            return False

        def __iter__(self):
            steps = 10
            for _ in range(steps):
                time.sleep(delay / steps)
                yield SimpleNamespace(type="ping")

        def get_final_message(self) -> SimpleNamespace:
            return SimpleNamespace(
                content=[SimpleNamespace(type="text", text=self._text)], stop_reason="end_turn",
            )

    def _fail(key: str) -> None:
        """Raise the error ``FAKE_LLM_MODE`` asks for; return in ``ok`` mode."""
        if mode == "auth":
            raise anthropic.AuthenticationError(
                f"invalid x-api-key: {key}",
                response=httpx.Response(401, request=request), body=None,
            )
        if mode == "rate":
            raise anthropic.RateLimitError(
                "rate_limit_error",
                response=httpx.Response(429, request=request, headers={"retry-after": "7"}),
                body=None,
            )
        if mode == "network":
            raise anthropic.APIConnectionError(
                message=f"connection reset while sending key {key}", request=request,
            )
        if mode == "timeout":
            raise anthropic.APITimeoutError(request=request)
        if mode == "server":
            raise anthropic.InternalServerError(
                f"upstream failure for key {key}",
                response=httpx.Response(500, request=request), body=None,
            )

    class FakeMessages:
        def __init__(self, api_key: str) -> None:
            self._key = api_key

        def stream(self, *, model, max_tokens, system, messages):
            _record({"model": model, "key_sha256": hashlib.sha256(self._key.encode()).hexdigest()})
            if stray:
                print(f"stray print from a library: {self._key}")
                os.write(1, b"stray write to fd 1\n")
            _fail(self._key)
            return FakeStream(_respond(system, messages[0]["content"]))

    class FakeModels:
        def __init__(self, api_key: str, options: dict) -> None:
            self._key = api_key
            self._options = options

        def list(self, **kwargs: object) -> SimpleNamespace:
            _record({
                "method": "models.list",
                "params": kwargs,
                "options": self._options,
                "key_sha256": hashlib.sha256(self._key.encode()).hexdigest(),
            })
            if stray:
                print(f"stray print from a library: {self._key}")
            _fail(self._key)
            return SimpleNamespace(data=[SimpleNamespace(id="claude-opus-4-6")])

    class FakeAnthropic:
        def __init__(self, *, api_key: str, _options: dict | None = None, **_kwargs: object) -> None:
            self._key = api_key
            self.messages = FakeMessages(api_key)
            self.models = FakeModels(api_key, _options or {})

        def with_options(self, **options: object) -> FakeAnthropic:
            return FakeAnthropic(api_key=self._key, _options=options)

    class FakeDDGS:
        def __enter__(self) -> FakeDDGS:
            return self

        def __exit__(self, *exc: object) -> bool:
            return False

        def text(self, query: str, max_results: int = 5) -> list[dict]:
            if os.environ.get("FAKE_SEARCH") == "empty":
                return []
            slug = abs(hash(query)) % 1000
            return [{"href": f"https://example.test/{slug}", "title": query, "body": "snippet"}]

    anthropic.Anthropic = FakeAnthropic  # type: ignore[misc]
    ddgs.DDGS = FakeDDGS  # type: ignore[misc]
    trafilatura.fetch_url = lambda url, *a, **k: f"<html><body>{url}</body></html>"
    trafilatura.extract = lambda html, *a, **k: f"Fetched text from {html[12:60]}"


if __name__ == "__main__":
    install()
    from adversarial_wiki.server import main

    sys.exit(main(sys.argv[1:]))
