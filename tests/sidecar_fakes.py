"""Run the helper server with a fake OpenRouter connection, web search and fetch.

Contract tests start this file as a subprocess (``python -I sidecar_fakes.py``)
and drive the real server over its pipes. Nothing here touches the network:

- ``llm``'s HTTP opener is replaced (``llm.set_opener``) by one that answers
  ``POST /chat/completions`` with a canned OpenRouter event stream chosen by
  the system prompt, so the real ``llm.call`` (key handling, request
  building, stream parsing, cancellation, error mapping) runs. ``GET /key``
  (used by ``key.check``) fails the same way as a completion in each
  ``FAKE_LLM_MODE``.
- ``ddgs.DDGS`` and ``trafilatura.fetch_url`` / ``extract`` return canned
  results.

Behaviour is chosen with environment variables:

``FAKE_LLM_MODE``
    ``ok`` (default), ``auth`` (401 whose body contains the key), ``rate``
    (429 with ``Retry-After: 7``), ``network`` (connection error whose text
    contains the key), ``timeout`` (request timed out), ``server`` (500
    whose body contains the key) or ``midstream`` (a 200 stream that ends
    with an error chunk whose message contains the key).
``FAKE_LLM_DELAY``
    Seconds each LLM call takes (streamed in small steps, so a cancel lands
    mid-call too). Default 0.
``FAKE_SEARCH``
    ``results`` (default) or ``empty`` (every query returns nothing).
``FAKE_STRAY_OUTPUT``
    ``1`` makes every request ``print()`` a line containing the API key and
    write straight to file descriptor 1, to prove neither reaches the
    protocol stream and the key is redacted from the log.
``FAKE_RECORD``
    Path of a file that gets one JSON line per request: the method, URL,
    timeout, the model (completions only) and the SHA-256 of the key sent
    in the ``Authorization`` header.
"""

from __future__ import annotations

import hashlib
import json
import os
import sys
import urllib.error

from adversarial_wiki import fakes
from adversarial_wiki.fakes import respond as _respond  # canned answers shared with --fake


def _record(entry: dict) -> None:
    path = os.environ.get("FAKE_RECORD")
    if path:
        with open(path, "a", encoding="utf-8") as f:
            f.write(json.dumps(entry) + "\n")


def install() -> None:
    import ddgs

    from adversarial_wiki import llm
    from adversarial_wiki.sources import import_trafilatura

    trafilatura = import_trafilatura()
    mode = os.environ.get("FAKE_LLM_MODE", "ok")
    delay = float(os.environ.get("FAKE_LLM_DELAY", "0"))
    stray = os.environ.get("FAKE_STRAY_OUTPUT") == "1"

    def _fail(url: str, key: str) -> None:
        """Raise the error ``FAKE_LLM_MODE`` asks for; return otherwise."""
        if mode == "auth":
            raise fakes.http_error(url, 401, {"error": {"code": 401, "message": f"Invalid key {key}"}})
        if mode == "rate":
            raise fakes.http_error(
                url, 429, {"error": {"code": 429, "message": "Rate limit exceeded",
                                     "metadata": {"error_type": "rate_limit_exceeded"}}},
                headers={"Retry-After": "7"},
            )
        if mode == "network":
            raise urllib.error.URLError(ConnectionResetError(f"connection reset sending key {key}"))
        if mode == "timeout":
            raise urllib.error.URLError(TimeoutError("timed out"))
        if mode == "server":
            raise fakes.http_error(url, 500, {"error": {"code": 500, "message": f"upstream failure {key}"}})

    def fake_open(request, timeout: float) -> fakes.FakeResponse:
        url = request.full_url
        key = request.get_header("Authorization", "").removeprefix("Bearer ")
        entry = {"method": request.get_method(), "url": url, "timeout": timeout,
                 "key_sha256": hashlib.sha256(key.encode()).hexdigest()}
        if request.get_method() == "POST":
            entry["model"] = json.loads(request.data)["model"]
        _record(entry)
        if stray:
            print(f"stray print from a library: {key}")
            os.write(1, b"stray write to fd 1\n")
        _fail(url, key)
        if url.endswith("/key"):
            return fakes.FakeResponse(json.dumps(fakes.KEY_INFO).encode(), "application/json")
        if mode == "midstream":
            body = fakes.sse([
                fakes.chunk("partial "),
                fakes.chunk("", "error", error={"code": 502, "message": f"provider died {key}",
                                                "metadata": {"error_type": "provider_unavailable"}}),
            ])
            return fakes.FakeResponse(body, "text/event-stream", delay=delay)
        system, user = fakes.prompt_of(request)
        return fakes.FakeResponse(fakes.completion_stream(_respond(system, user)),
                                  "text/event-stream", delay=delay)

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

    llm.set_opener(fake_open)
    ddgs.DDGS = FakeDDGS  # type: ignore[misc]
    trafilatura.fetch_url = lambda url, *a, **k: f"<html><body>{url}</body></html>"
    trafilatura.extract = lambda html, *a, **k: f"Fetched text from {html[12:60]}"


if __name__ == "__main__":
    install()
    from adversarial_wiki.server import main

    sys.exit(main(sys.argv[1:]))
