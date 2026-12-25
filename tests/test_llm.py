"""Tests for adversarial_wiki.llm: the OpenRouter client (issues 22 and 49).

Two kinds of fakes, and no request ever leaves the machine:

- ``api`` replaces the module's HTTP opener (``llm.set_opener``) with one
  that records each ``urllib`` request and answers with canned bytes, so the
  real request building and response parsing run.
- ``local_server`` runs a throwaway HTTP server on 127.0.0.1 and points
  ``llm.BASE_URL`` at it, so the real ``urllib`` opener runs too: streaming
  over a socket, timeouts, refused connections and redirects.

No real API key is used; the keys here are made-up strings.
"""

from __future__ import annotations

import http.server
import json
import logging
import socket
import threading
import time
import urllib.error

import pytest

from adversarial_wiki import fakes, llm
from adversarial_wiki.errors import Cancelled, LLMError, MissingApiKey
from adversarial_wiki.reporting import CancelToken

FAKE_KEY = "sk-or-v1-" + "0123456789abcdef" * 4  # the documented shape, not a real key


def _sent_key(request) -> str | None:
    auth = request.get_header("Authorization") or ""
    return auth.removeprefix("Bearer ") if auth.startswith("Bearer ") else None


class FakeAPI:
    """Records requests and answers them with a configurable response."""

    def __init__(self) -> None:
        self.requests: list = []
        self.timeouts: list[float] = []
        self.status = 200
        self.body: bytes = fakes.completion_stream("ok")
        self.content_type = "text/event-stream"
        self.headers: dict[str, str] = {}
        self.raise_exc: BaseException | None = None
        self.on_request = None
        self.responses: list[fakes.FakeResponse] = []

    def open(self, request, timeout):
        self.requests.append(request)
        self.timeouts.append(timeout)
        if self.on_request:
            self.on_request()
        if self.raise_exc is not None:
            raise self.raise_exc
        if self.status != 200:
            raise urllib.error.HTTPError(
                request.full_url, self.status, "error", fakes._headers("application/json", self.headers),
                __import__("io").BytesIO(self.body),
            )
        response = fakes.FakeResponse(self.body, self.content_type, headers=self.headers)
        self.responses.append(response)
        return response

    @property
    def last_json(self) -> dict:
        return json.loads(self.requests[-1].data)


@pytest.fixture
def clean_llm(monkeypatch):
    monkeypatch.setattr(llm, "_configured_api_key", None)
    monkeypatch.setattr(llm, "_configured_model", None)
    monkeypatch.delenv(llm.MODEL_ENV_VAR, raising=False)
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.setenv("OPENROUTER_API_KEY", FAKE_KEY)
    yield
    llm.set_opener(None)


@pytest.fixture
def api(clean_llm):
    fake = FakeAPI()
    llm.set_opener(fake.open)
    return fake


def _error_body(code: int, message: str, error_type: str | None = None) -> bytes:
    error: dict = {"code": code, "message": message}
    if error_type:
        error["metadata"] = {"error_type": error_type}
    return json.dumps({"error": error}).encode()


# ---------------------------------------------------------------------------
# Request shape and streaming
# ---------------------------------------------------------------------------

def test_call_streams_and_returns_text(api):
    assert llm.call("sys", "hello", max_tokens=123) == "ok"

    request = api.requests[-1]
    assert request.get_method() == "POST"
    assert request.full_url == "https://openrouter.ai/api/v1/chat/completions"
    assert request.get_header("Content-type") == "application/json"
    assert request.get_header("User-agent").startswith("adversarial-wiki/")
    assert _sent_key(request) == FAKE_KEY
    assert api.timeouts[-1] == llm.CALL_TIMEOUT
    body = api.last_json
    assert body == {
        "model": "anthropic/claude-opus-4.6",
        "max_tokens": 123,
        "stream": True,
        "messages": [{"role": "system", "content": "sys"}, {"role": "user", "content": "hello"}],
    }
    assert api.responses[-1].closed


def test_no_attribution_headers_are_sent(api):
    llm.call("sys", "user")
    headers = {name.lower() for name, _ in api.requests[-1].header_items()}
    assert not headers & {"http-referer", "x-title", "x-openrouter-title"}


def test_empty_system_prompt_sends_only_the_user_message(api):
    llm.call("", "user")
    assert api.last_json["messages"] == [{"role": "user", "content": "user"}]


def test_call_joins_content_deltas_and_skips_comments_reasoning_and_bad_events(api):
    api.body = fakes.sse([
        ": OPENROUTER PROCESSING\n\n",
        "event: message\nid: 1\n",
        {"choices": [{"delta": {"role": "assistant", "content": None, "reasoning": "hmm"}}]},
        fakes.chunk("Hello, "),
        "data: {not json\n\n",
        "data: [1, 2]\n\n",
        {"choices": []},
        {"choices": "nope"},
        {"choices": [None]},
        {"choices": [{"delta": "nope"}]},
        {"choices": [{"delta": {"content": 5}}]},
        fakes.chunk("world."),
        fakes.chunk("", "stop"),
        fakes.chunk("", "stop", usage={"prompt_tokens": 1, "completion_tokens": 2}),
    ])
    assert llm.call("sys", "user") == "Hello, world."


def test_multi_line_data_fields_are_joined():
    completion = llm._Completion()
    body = (
        'data: {"choices": [{"delta": {"content": "a"},\n'
        'data:  "finish_reason": "stop"}]}\n\n'
        "data: [DONE]\n\n"
    ).encode()
    llm._read_stream(fakes.FakeResponse(body, "text/event-stream"), completion, None)
    assert (completion.text, completion.finish_reason, completion.done) == ("a", "stop", True)


def test_usage_is_optional_and_logged_only_at_debug(api, caplog):
    caplog.set_level(logging.DEBUG, logger="adversarial_wiki.llm")
    api.body = fakes.sse([fakes.chunk("x", "stop")])  # no usage chunk at all
    assert llm.call("sys", "user") == "x"
    api.body = fakes.completion_stream("y")
    assert llm.call("sys", "user") == "y"
    assert "prompt_tokens=5 completion_tokens=7" in caplog.text


def test_non_streaming_json_body_is_parsed(api):
    api.content_type = "application/json"
    api.body = json.dumps({
        "choices": [{"message": {"role": "assistant", "content": "plain"}, "finish_reason": "stop"}],
    }).encode()
    assert llm.call("sys", "user") == "plain"


@pytest.mark.parametrize("body", [
    {"choices": []},
    {"choices": None},
    {"choices": [{"message": None}]},
    {"choices": [{"message": {"content": None}, "finish_reason": "stop"}]},
    {"choices": [{"message": {"content": ""}, "finish_reason": "stop"}]},
    {},
    [],
])
def test_non_streaming_body_without_text_raises_llm_error(api, body):
    api.content_type = "application/json"
    api.body = json.dumps(body).encode()
    with pytest.raises(LLMError, match="returned no text"):
        llm.call("sys", "user")


def test_unreadable_non_streaming_body_raises_llm_error(api):
    api.content_type = "application/json"
    api.body = b"<html>gateway</html>"
    with pytest.raises(LLMError, match="could not be read"):
        llm.call("sys", "user")


# ---------------------------------------------------------------------------
# Empty, malformed and truncated streams
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("events", [
    [{"choices": []}, fakes.chunk("", "stop")],
    [fakes.chunk("", "stop")],
    [{"choices": [{"delta": {}, "finish_reason": "stop"}]}],
    ["data: not json at all\n\n"],
    [],
])
def test_stream_without_text_raises_llm_error(api, events):
    api.body = fakes.sse(events)
    with pytest.raises(LLMError, match="returned no text") as info:
        llm.call("sys", "user")
    assert info.value.kind == "error"


def test_stream_that_ends_without_done_or_finish_reason_is_a_network_error(api):
    api.body = fakes.sse([fakes.chunk("partial")], done=False)
    with pytest.raises(LLMError, match="closed before the response finished") as info:
        llm.call("sys", "user")
    assert info.value.kind == "network"


def test_stream_without_done_but_with_a_finish_reason_is_complete(api):
    api.body = fakes.sse([fakes.chunk("all"), fakes.chunk("", "stop")], done=False)
    assert llm.call("sys", "user") == "all"


def test_length_finish_reason_with_text_returns_it_with_a_warning(api, caplog):
    api.body = fakes.completion_stream("cut off", finish_reason="length")
    with caplog.at_level(logging.WARNING, logger="adversarial_wiki.llm"):
        assert llm.call("sys", "user", max_tokens=50) == "cut off"
    assert "cut off at max_tokens=50" in caplog.text


def test_length_finish_reason_without_text_raises_llm_error(api):
    api.body = fakes.sse([fakes.chunk("", "length")])
    with pytest.raises(LLMError, match=r"whole output budget \(max_tokens=99\)"):
        llm.call("sys", "user", max_tokens=99)


def test_content_filter_without_text_raises_llm_error(api):
    api.body = fakes.sse([fakes.chunk("", "content_filter")])
    with pytest.raises(LLMError, match="content filter"):
        llm.call("sys", "user")


def test_oversized_stream_raises_llm_error(api, monkeypatch):
    monkeypatch.setattr(llm, "MAX_RESPONSE_BYTES", 100)
    api.body = fakes.completion_stream("x" * 500)
    with pytest.raises(LLMError, match="too large"):
        llm.call("sys", "user")


# ---------------------------------------------------------------------------
# Error payloads
# ---------------------------------------------------------------------------

def test_mid_stream_error_chunk_raises_with_its_code(api):
    api.body = fakes.sse([
        fakes.chunk("partial "),
        fakes.chunk("", "error", error={"code": 502, "message": f"provider died {FAKE_KEY}",
                                        "metadata": {"error_type": "provider_unavailable"}}),
    ])
    with pytest.raises(LLMError) as info:
        llm.call("sys", "user")
    assert (info.value.status, info.value.error_type) == (502, "provider_unavailable")
    assert "unavailable" in str(info.value)
    assert FAKE_KEY not in str(info.value) and "provider died" not in str(info.value)


def test_mid_stream_rate_limit_is_classified_as_rate_limit(api):
    api.body = fakes.sse([fakes.chunk("", "error", error={"code": 429, "message": "slow down"})])
    with pytest.raises(LLMError) as info:
        llm.call("sys", "user")
    assert info.value.kind == "rate_limit"


def test_error_on_the_choice_raises(api):
    api.body = fakes.sse([
        {"choices": [{"delta": {"content": "x"}, "finish_reason": "error",
                      "error": {"code": 500, "message": "secret detail"}}]},
    ])
    with pytest.raises(LLMError, match="server error") as info:
        llm.call("sys", "user")
    assert "secret detail" not in str(info.value)


def test_error_finish_reason_without_error_object_raises(api):
    api.body = fakes.sse([fakes.chunk("partial"), fakes.chunk("", "error")])
    with pytest.raises(LLMError, match="reported an error"):
        llm.call("sys", "user")


def test_error_with_a_malformed_code_still_raises(api):
    api.body = fakes.sse([{"error": {"code": "weird", "message": "x"}}])
    with pytest.raises(LLMError, match="reported an error") as info:
        llm.call("sys", "user")
    assert info.value.status is None


def test_error_body_in_a_200_json_response_raises(api):
    """A non-streaming 200 whose body holds only an error (documented)."""
    api.content_type = "application/json"
    api.body = _error_body(502, "upstream exploded", "provider_unavailable")
    with pytest.raises(LLMError) as info:
        llm.call("sys", "user")
    assert info.value.status == 502
    assert "upstream exploded" not in str(info.value)


def test_unsafe_error_type_is_dropped(api):
    api.body = fakes.sse([{"error": {"code": 400, "message": "x",
                                     "metadata": {"error_type": f"leak {FAKE_KEY}"}}}])
    with pytest.raises(LLMError) as info:
        llm.call("sys", "user")
    assert info.value.error_type is None


# ---------------------------------------------------------------------------
# HTTP errors
# ---------------------------------------------------------------------------

def test_401_is_an_auth_error_without_upstream_text(api):
    api.status = 401
    api.body = _error_body(401, f"Invalid API key {FAKE_KEY}")
    with pytest.raises(LLMError, match=r"rejected the API key \(401\)") as info:
        llm.call("sys", "user")
    assert (info.value.kind, info.value.status) == ("auth", 401)
    assert FAKE_KEY not in str(info.value)
    assert info.value.__cause__ is None and info.value.__suppress_context__


def test_429_is_a_rate_limit_with_retry_after(api):
    api.status = 429
    api.headers = {"Retry-After": "12"}
    api.body = _error_body(429, "Rate limit exceeded", "rate_limit_exceeded")
    with pytest.raises(LLMError, match=r"rate limit was reached \(429\)") as info:
        llm.call("sys", "user")
    assert (info.value.kind, info.value.retry_after, info.value.error_type) == (
        "rate_limit", 12, "rate_limit_exceeded")


def test_429_with_a_non_numeric_retry_after_has_none(api):
    api.status = 429
    api.headers = {"Retry-After": "Wed, 21 Oct 2026 07:28:00 GMT"}
    with pytest.raises(LLMError) as info:
        llm.call("sys", "user")
    assert info.value.retry_after is None


@pytest.mark.parametrize("status, error_type, phrase", [
    (400, None, "rejected the request (400)"),
    (400, "context_length_exceeded", "context window"),
    (402, None, "run out of credits (402)"),
    (403, None, "refused the request (403)"),
    (404, None, "does not know this model (404)"),
    (408, None, "did not answer in time (408)"),
    (500, None, "server error (500)"),
    (502, None, "unavailable right now (502)"),
    (503, None, "unavailable right now (503)"),
    (418, None, "failed (HTTP 418)"),
])
def test_other_statuses_get_plain_messages(api, status, error_type, phrase):
    api.status = status
    api.body = _error_body(status, f"upstream says {FAKE_KEY}", error_type)
    with pytest.raises(LLMError) as info:
        llm.call("sys", "user")
    assert phrase in str(info.value)
    assert (info.value.kind, info.value.status) == ("error", status)
    assert "upstream says" not in str(info.value)


def test_unparseable_error_body_still_maps_the_status(api):
    api.status = 401
    api.body = b"<html>nope</html>"
    with pytest.raises(LLMError) as info:
        llm.call("sys", "user")
    assert info.value.kind == "auth"


# ---------------------------------------------------------------------------
# Network failures
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("exc, timeout", [
    (urllib.error.URLError(ConnectionRefusedError(f"refused {FAKE_KEY}")), False),
    (urllib.error.URLError(TimeoutError("timed out")), True),
    (TimeoutError("read timed out"), True),
    (ConnectionResetError("reset"), False),
])
def test_network_failures_are_network_errors(api, exc, timeout):
    api.raise_exc = exc
    with pytest.raises(LLMError) as info:
        llm.call("sys", "user")
    assert (info.value.kind, info.value.timeout) == ("network", timeout)
    assert FAKE_KEY not in str(info.value)


def test_connection_dropped_mid_stream_is_a_network_error(api, monkeypatch):
    def broken_readline(self, limit=-1):
        raise ConnectionResetError("dropped")

    monkeypatch.setattr(fakes.FakeResponse, "readline", broken_readline)
    with pytest.raises(LLMError) as info:
        llm.call("sys", "user")
    assert info.value.kind == "network"
    assert api.responses[-1].closed


# ---------------------------------------------------------------------------
# Model selection
# ---------------------------------------------------------------------------

def test_default_model_is_the_verified_openrouter_id():
    assert llm.DEFAULT_MODEL == "anthropic/claude-opus-4.6"
    assert llm.MODEL == llm.DEFAULT_MODEL


def test_get_model_default(api):
    assert llm.get_model() == "anthropic/claude-opus-4.6"


def test_model_from_environment(api, monkeypatch):
    monkeypatch.setenv(llm.MODEL_ENV_VAR, "anthropic/claude-sonnet-4.6")
    llm.call("sys", "user")
    assert api.last_json["model"] == "anthropic/claude-sonnet-4.6"


def test_blank_model_environment_falls_back_to_default(api, monkeypatch):
    monkeypatch.setenv(llm.MODEL_ENV_VAR, "   ")
    assert llm.get_model() == "anthropic/claude-opus-4.6"


def test_configured_model_overrides_environment(api, monkeypatch):
    monkeypatch.setenv(llm.MODEL_ENV_VAR, "anthropic/claude-sonnet-4.6")
    llm.configure(model="openai/gpt-test")
    llm.call("sys", "user")
    assert api.last_json["model"] == "openai/gpt-test"

    llm.configure()  # clearing the override restores the environment value
    assert llm.get_model() == "anthropic/claude-sonnet-4.6"


def test_per_call_model_overrides_everything(api):
    llm.configure(model="openai/gpt-test")
    llm.call("sys", "user", model="google/gemini-test")
    assert api.last_json["model"] == "google/gemini-test"


# ---------------------------------------------------------------------------
# API key handling
# ---------------------------------------------------------------------------

def test_configured_api_key_is_used_without_environment(api, monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY")
    llm.configure(api_key="sk-or-v1-configured-not-real")
    llm.call("sys", "user")
    assert _sent_key(api.requests[-1]) == "sk-or-v1-configured-not-real"


def test_configured_api_key_overrides_environment(api):
    llm.configure(api_key="sk-or-v1-configured-not-real")
    llm.call("sys", "user")
    assert _sent_key(api.requests[-1]) == "sk-or-v1-configured-not-real"


def test_key_change_takes_effect_on_the_next_call(api):
    llm.call("sys", "user")
    llm.configure(api_key="sk-or-v1-other-not-real")
    llm.call("sys", "user")
    assert [_sent_key(r) for r in api.requests] == [FAKE_KEY, "sk-or-v1-other-not-real"]


def test_missing_api_key_raises_typed_error(api, monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY")
    with pytest.raises(MissingApiKey, match="OPENROUTER_API_KEY is not set"):
        llm.call("sys", "user")
    assert api.requests == []


def test_anthropic_environment_key_is_ignored(api, monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-api03-must-not-be-used-000000")
    with pytest.raises(MissingApiKey, match="OPENROUTER_API_KEY is not set"):
        llm.call("sys", "user")
    with pytest.raises(MissingApiKey):
        llm.check_key()
    assert api.requests == []


@pytest.mark.parametrize("where", ["env", "configure"])
def test_an_anthropic_key_is_never_sent(api, monkeypatch, where):
    anthropic_key = "sk-ant-api03-" + "a" * 40
    if where == "env":
        monkeypatch.setenv("OPENROUTER_API_KEY", anthropic_key)
    else:
        llm.configure(api_key=anthropic_key)
    with pytest.raises(MissingApiKey, match="Anthropic keys no longer work") as info:
        llm.call("sys", "user")
    assert anthropic_key not in str(info.value)
    with pytest.raises(MissingApiKey):
        llm.check_key()
    assert api.requests == []


def test_clearing_configured_key_falls_back_to_environment(api, monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY")
    llm.configure(api_key="sk-or-v1-configured-not-real")
    llm.configure()
    with pytest.raises(MissingApiKey):
        llm.call("sys", "user")


def test_key_never_appears_in_logs(api, caplog):
    caplog.set_level(logging.DEBUG)
    llm.configure(api_key=FAKE_KEY, model="anthropic/claude-opus-4.6")
    llm.call("sys", "user")
    api.status = 401
    api.body = _error_body(401, f"bad key {FAKE_KEY}")
    with pytest.raises(LLMError):
        llm.call("sys", "user")
    with pytest.raises(LLMError):
        llm.check_key()
    assert FAKE_KEY not in caplog.text
    assert FAKE_KEY[9:30] not in caplog.text


# ---------------------------------------------------------------------------
# Cancellation
# ---------------------------------------------------------------------------

def test_cancelled_before_call_makes_no_request(api):
    token = CancelToken()
    token.cancel()
    with pytest.raises(Cancelled):
        llm.call("sys", "user", cancel=token)
    assert api.requests == []


def test_cancelled_while_streaming_raises_and_closes_the_stream(api):
    token = CancelToken()
    api.on_request = token.cancel  # cancel arrives after the request is sent
    with pytest.raises(Cancelled):
        llm.call("sys", "user", cancel=token)
    assert len(api.requests) == 1
    assert api.responses[-1].closed


def test_uncancelled_token_returns_text(api):
    api.body = fakes.sse([fakes.chunk("a"), fakes.chunk("b"), fakes.chunk("", "stop")])
    assert llm.call("sys", "user", cancel=CancelToken()) == "ab"


# ---------------------------------------------------------------------------
# check_key (Settings "Test key"; issues 27 and 49)
# ---------------------------------------------------------------------------

def test_check_key_gets_the_key_endpoint(api):
    api.content_type = "application/json"
    api.body = json.dumps(fakes.KEY_INFO).encode()
    llm.check_key()
    request = api.requests[-1]
    assert request.get_method() == "GET"
    assert request.full_url == "https://openrouter.ai/api/v1/key"
    assert request.data is None
    assert _sent_key(request) == FAKE_KEY
    assert api.timeouts[-1] == llm.KEY_CHECK_TIMEOUT


@pytest.mark.parametrize("status, kind", [(401, "auth"), (403, "auth"), (429, "rate_limit"),
                                          (500, "error"), (502, "error")])
def test_check_key_failures_are_classified(api, status, kind):
    api.status = status
    api.body = _error_body(status, f"no {FAKE_KEY}")
    with pytest.raises(LLMError) as info:
        llm.check_key()
    assert (info.value.kind, info.value.status) == (kind, status)
    assert FAKE_KEY not in str(info.value)
    assert len(api.requests) == 1  # not retried


@pytest.mark.parametrize("exc, timeout", [
    (urllib.error.URLError(OSError("no route")), False),
    (urllib.error.URLError(TimeoutError()), True),
])
def test_check_key_network_failures(api, exc, timeout):
    api.raise_exc = exc
    with pytest.raises(LLMError) as info:
        llm.check_key()
    assert (info.value.kind, info.value.timeout) == ("network", timeout)


@pytest.mark.parametrize("body", [b"", b"[]", b'{"data": null}', b"<html>", b'{"error": {}}'])
def test_check_key_rejects_an_unexpected_answer(api, body):
    api.content_type = "application/json"
    api.body = body
    with pytest.raises(LLMError, match="unexpected answer"):
        llm.check_key()


def test_check_key_without_a_key_sends_nothing(api, monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY")
    with pytest.raises(MissingApiKey):
        llm.check_key()
    assert api.requests == []


# ---------------------------------------------------------------------------
# The real urllib opener, against a server on 127.0.0.1
# ---------------------------------------------------------------------------

class _Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    routes: dict = {}
    seen: list = []

    def log_message(self, *args):  # keep test output quiet
        pass

    def _serve(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        type(self).seen.append((self.command, self.path, dict(self.headers), body))
        route = type(self).routes.get(self.path)
        if route is None:
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        route(self)

    do_GET = _serve
    do_POST = _serve


@pytest.fixture
def local_server(clean_llm, monkeypatch):
    _Handler.routes = {}
    _Handler.seen = []
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    httpd.daemon_threads = True
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    monkeypatch.setattr(llm, "BASE_URL", f"http://127.0.0.1:{httpd.server_port}/api/v1")
    yield _Handler
    httpd.shutdown()
    httpd.server_close()


def _send(handler, status, body: bytes, content_type: str, headers: dict | None = None):
    handler.send_response(status)
    handler.send_header("Content-Type", content_type)
    handler.send_header("Content-Length", str(len(body)))
    for name, value in (headers or {}).items():
        handler.send_header(name, value)
    handler.end_headers()
    handler.wfile.write(body)


def test_real_opener_streams_chunked_sse(local_server):
    def stream(handler):
        handler.send_response(200)
        handler.send_header("Content-Type", "text/event-stream")
        handler.send_header("Transfer-Encoding", "chunked")
        handler.end_headers()
        for piece in [b": OPENROUTER PROCESSING\n\n", fakes.sse([fakes.chunk("Hi "), fakes.chunk("there")],
                                                                 done=False),
                      fakes.sse([fakes.chunk("", "stop")])]:
            handler.wfile.write(f"{len(piece):x}\r\n".encode() + piece + b"\r\n")
            handler.wfile.flush()
        handler.wfile.write(b"0\r\n\r\n")

    local_server.routes["/api/v1/chat/completions"] = stream
    assert llm.call("sys", "user") == "Hi there"
    method, path, headers, body = local_server.seen[-1]
    assert (method, path) == ("POST", "/api/v1/chat/completions")
    assert headers["Authorization"] == f"Bearer {FAKE_KEY}"
    assert json.loads(body)["stream"] is True


def test_real_opener_maps_http_errors(local_server):
    local_server.routes["/api/v1/chat/completions"] = lambda h: _send(
        h, 429, _error_body(429, "slow"), "application/json", {"Retry-After": "3"})
    local_server.routes["/api/v1/key"] = lambda h: _send(
        h, 401, _error_body(401, "No cookie auth credentials found"), "application/json")
    with pytest.raises(LLMError) as info:
        llm.call("sys", "user")
    assert (info.value.kind, info.value.retry_after) == ("rate_limit", 3)
    with pytest.raises(LLMError) as info:
        llm.check_key()
    assert info.value.kind == "auth"


def test_real_opener_check_key_success(local_server):
    local_server.routes["/api/v1/key"] = lambda h: _send(
        h, 200, json.dumps(fakes.KEY_INFO).encode(), "application/json")
    llm.check_key()
    method, path, headers, _ = local_server.seen[-1]
    assert (method, path, headers["Authorization"]) == ("GET", "/api/v1/key", f"Bearer {FAKE_KEY}")


def test_real_opener_refuses_redirects_so_the_key_never_follows(local_server):
    local_server.routes["/api/v1/key"] = lambda h: _send(
        h, 302, b"", "text/plain", {"Location": "/elsewhere"})
    local_server.routes["/elsewhere"] = lambda h: pytest.fail("redirect was followed")
    with pytest.raises(LLMError, match="HTTP 302"):
        llm.check_key()
    assert [path for _, path, _, _ in local_server.seen] == ["/api/v1/key"]


def test_real_opener_times_out_as_a_network_error(local_server, monkeypatch):
    def stall(handler):
        handler.send_response(200)
        handler.send_header("Content-Type", "text/event-stream")
        handler.send_header("Transfer-Encoding", "chunked")
        handler.end_headers()
        handler.wfile.flush()
        time.sleep(2)

    def stall_headers(handler):
        time.sleep(2)

    monkeypatch.setattr(llm, "CALL_TIMEOUT", 0.3)
    local_server.routes["/api/v1/chat/completions"] = stall
    local_server.routes["/api/v1/key"] = stall_headers
    with pytest.raises(LLMError) as info:
        llm.call("sys", "user")
    assert (info.value.kind, info.value.timeout) == ("network", True)
    with pytest.raises(LLMError) as info:
        llm.check_key(timeout=0.3)
    assert (info.value.kind, info.value.timeout) == ("network", True)


def test_real_opener_connection_refused_is_a_network_error(clean_llm, monkeypatch):
    with socket.socket() as probe:  # a port nothing listens on
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    monkeypatch.setattr(llm, "BASE_URL", f"http://127.0.0.1:{port}/api/v1")
    # Windows retries a refused loopback connect for about two seconds before
    # failing, so the timeout must be longer than that to see the refusal.
    with pytest.raises(LLMError) as info:
        llm.check_key(timeout=10)
    assert (info.value.kind, info.value.timeout) == ("network", False)
    with pytest.raises(LLMError) as info:
        llm.call("sys", "user")
    assert info.value.kind == "network"
