"""Tests for adversarial_wiki.llm (issue 22).

The Anthropic SDK is exercised for real, but its HTTP transport is replaced
with a ``MockTransport`` (from the SDK's own HTTP library) that replays a
canned server-sent-event stream.
No request leaves the process and no real API key is used.
"""

from __future__ import annotations

import json

import anthropic
import pytest

# anthropic>=2 is built on httpx2; older releases use httpx. The mock
# transport must come from the same library the SDK's client uses.
if int(anthropic.__version__.split(".")[0]) >= 2:
    import httpx2 as httpx
else:  # pragma: no cover - depends on the installed SDK
    import httpx

from adversarial_wiki import llm
from adversarial_wiki.errors import Cancelled, LLMError, MissingApiKey
from adversarial_wiki.reporting import CancelToken

FAKE_KEY = "test-key-not-real"


def _sent_key(request) -> str | None:
    """API key the SDK sent: ``x-api-key`` (SDK 0.x) or a Bearer token (SDK 2.x)."""
    if "x-api-key" in request.headers:
        return request.headers["x-api-key"]
    auth = request.headers.get("authorization", "")
    return auth.removeprefix("Bearer ") if auth.startswith("Bearer ") else None


def _sse(events: list[dict]) -> bytes:
    return "".join(
        f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events
    ).encode()


def _message_stream(blocks: list[dict], stop_reason: str = "end_turn") -> bytes:
    """Build an SSE body for a message whose content is ``blocks``."""
    events: list[dict] = [{
        "type": "message_start",
        "message": {
            "id": "msg_test", "type": "message", "role": "assistant",
            "model": "claude-opus-4-6", "content": [], "stop_reason": None,
            "stop_sequence": None, "usage": {"input_tokens": 5, "output_tokens": 1},
        },
    }]
    for i, block in enumerate(blocks):
        if block["type"] == "thinking":
            events += [
                {"type": "content_block_start", "index": i,
                 "content_block": {"type": "thinking", "thinking": "", "signature": ""}},
                {"type": "content_block_delta", "index": i,
                 "delta": {"type": "thinking_delta", "thinking": block["thinking"]}},
                {"type": "content_block_delta", "index": i,
                 "delta": {"type": "signature_delta", "signature": "sig"}},
            ]
        else:
            events += [
                {"type": "content_block_start", "index": i,
                 "content_block": {"type": "text", "text": ""}},
                {"type": "content_block_delta", "index": i,
                 "delta": {"type": "text_delta", "text": block["text"]}},
            ]
        events.append({"type": "content_block_stop", "index": i})
    events += [
        {"type": "message_delta", "delta": {"stop_reason": stop_reason, "stop_sequence": None},
         "usage": {"output_tokens": 10}},
        {"type": "message_stop"},
    ]
    return _sse(events)


class FakeAPI:
    """Records requests and answers them with a configurable response."""

    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []
        self.status = 200
        self.body = _message_stream([{"type": "text", "text": "ok"}])
        self.on_request = None

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if self.on_request:
            self.on_request()
        if self.status != 200:
            return httpx.Response(
                self.status,
                json={"type": "error", "error": {"type": "invalid_request_error", "message": "bad"}},
            )
        return httpx.Response(200, content=self.body,
                              headers={"content-type": "text/event-stream"})

    @property
    def last_json(self) -> dict:
        return json.loads(self.requests[-1].content)


@pytest.fixture
def api(monkeypatch):
    fake = FakeAPI()
    real_cls = anthropic.Anthropic

    def factory(**kwargs):
        return real_cls(
            **kwargs,
            max_retries=0,
            http_client=httpx.Client(transport=httpx.MockTransport(fake.handler)),
        )

    monkeypatch.setattr(anthropic, "Anthropic", factory)
    monkeypatch.setattr(llm, "_client", None)
    monkeypatch.setattr(llm, "_client_key", None)
    monkeypatch.setattr(llm, "_configured_api_key", None)
    monkeypatch.setattr(llm, "_configured_model", None)
    monkeypatch.delenv(llm.MODEL_ENV_VAR, raising=False)
    monkeypatch.setenv("ANTHROPIC_API_KEY", FAKE_KEY)
    return fake


# ---------------------------------------------------------------------------
# Streaming and text joining
# ---------------------------------------------------------------------------

def test_call_streams_and_returns_text(api):
    assert llm.call("sys", "hello", max_tokens=123) == "ok"

    body = api.last_json
    assert body["stream"] is True
    assert body["model"] == "claude-opus-4-6"
    assert body["max_tokens"] == 123
    assert body["system"] == "sys"
    assert body["messages"] == [{"role": "user", "content": "hello"}]
    assert _sent_key(api.requests[-1]) == FAKE_KEY


def test_call_joins_text_blocks_after_a_thinking_block(api):
    api.body = _message_stream([
        {"type": "thinking", "thinking": "Let me think about this."},
        {"type": "text", "text": "Hello, "},
        {"type": "text", "text": "world."},
    ])

    assert llm.call("sys", "user") == "Hello, world."


def test_call_with_only_non_text_blocks_raises_llm_error(api):
    api.body = _message_stream(
        [{"type": "thinking", "thinking": "..."}], stop_reason="max_tokens",
    )

    with pytest.raises(LLMError, match="no text.*max_tokens"):
        llm.call("sys", "user")


def test_api_error_is_wrapped_in_llm_error(api):
    api.status = 400

    with pytest.raises(LLMError, match="Anthropic API request failed") as excinfo:
        llm.call("sys", "user")
    assert isinstance(excinfo.value.__cause__, anthropic.APIError)
    assert FAKE_KEY not in str(excinfo.value)


# ---------------------------------------------------------------------------
# Model selection
# ---------------------------------------------------------------------------

def test_default_model_is_unchanged():
    assert llm.DEFAULT_MODEL == "claude-opus-4-6"
    assert llm.MODEL == "claude-opus-4-6"


def test_get_model_default(api):
    assert llm.get_model() == "claude-opus-4-6"


def test_model_from_environment(api, monkeypatch):
    monkeypatch.setenv(llm.MODEL_ENV_VAR, "claude-sonnet-4-5")
    llm.call("sys", "user")
    assert api.last_json["model"] == "claude-sonnet-4-5"


def test_blank_model_environment_falls_back_to_default(api, monkeypatch):
    monkeypatch.setenv(llm.MODEL_ENV_VAR, "   ")
    assert llm.get_model() == "claude-opus-4-6"


def test_configured_model_overrides_environment(api, monkeypatch):
    monkeypatch.setenv(llm.MODEL_ENV_VAR, "claude-sonnet-4-5")
    llm.configure(model="claude-haiku-4-5")
    llm.call("sys", "user")
    assert api.last_json["model"] == "claude-haiku-4-5"

    llm.configure()  # clearing the override restores the environment value
    assert llm.get_model() == "claude-sonnet-4-5"


def test_per_call_model_overrides_everything(api):
    llm.configure(model="claude-haiku-4-5")
    llm.call("sys", "user", model="claude-opus-4-1")
    assert api.last_json["model"] == "claude-opus-4-1"


# ---------------------------------------------------------------------------
# API key handling
# ---------------------------------------------------------------------------

def test_configured_api_key_is_used_without_environment(api, monkeypatch):
    monkeypatch.delenv("ANTHROPIC_API_KEY")
    llm.configure(api_key="configured-key-not-real")

    llm.call("sys", "user")

    assert _sent_key(api.requests[-1]) == "configured-key-not-real"


def test_configured_api_key_overrides_environment(api):
    llm.configure(api_key="configured-key-not-real")
    llm.call("sys", "user")
    assert _sent_key(api.requests[-1]) == "configured-key-not-real"


def test_client_is_rebuilt_when_key_changes(api):
    llm.call("sys", "user")
    first = llm._client
    llm.call("sys", "user")
    assert llm._client is first

    llm.configure(api_key="other-key-not-real")
    llm.call("sys", "user")
    assert llm._client is not first
    assert _sent_key(api.requests[-1]) == "other-key-not-real"


def test_missing_api_key_raises_typed_error(api, monkeypatch):
    monkeypatch.delenv("ANTHROPIC_API_KEY")

    with pytest.raises(MissingApiKey, match="ANTHROPIC_API_KEY is not set"):
        llm.call("sys", "user")
    assert api.requests == []


def test_clearing_configured_key_falls_back_to_environment(api, monkeypatch):
    monkeypatch.delenv("ANTHROPIC_API_KEY")
    llm.configure(api_key="configured-key-not-real")
    llm.configure()

    with pytest.raises(MissingApiKey):
        llm.call("sys", "user")


# ---------------------------------------------------------------------------
# Cancellation
# ---------------------------------------------------------------------------

def test_cancelled_before_call_makes_no_request(api):
    token = CancelToken()
    token.cancel()

    with pytest.raises(Cancelled):
        llm.call("sys", "user", cancel=token)
    assert api.requests == []


def test_cancelled_while_streaming_raises(api):
    token = CancelToken()
    api.on_request = token.cancel  # cancel arrives after the request is sent

    with pytest.raises(Cancelled):
        llm.call("sys", "user", cancel=token)
    assert len(api.requests) == 1


def test_uncancelled_token_returns_text(api):
    api.body = _message_stream([{"type": "text", "text": "a"}, {"type": "text", "text": "b"}])
    assert llm.call("sys", "user", cancel=CancelToken()) == "ab"


# ---------------------------------------------------------------------------
# check_key (Settings "Test key"; issue #27)
# ---------------------------------------------------------------------------

def test_check_key_lists_one_model_with_the_real_sdk(api):
    api.body = json.dumps({
        "data": [{"type": "model", "id": "claude-opus-4-6", "display_name": "Claude Opus 4.6",
                  "created_at": "2026-01-01T00:00:00Z"}],
        "has_more": False, "first_id": "claude-opus-4-6", "last_id": "claude-opus-4-6",
    }).encode()
    llm.check_key()
    request = api.requests[-1]
    assert request.method == "GET"
    assert request.url.path == "/v1/models"
    assert request.url.params["limit"] == "1"
    assert _sent_key(request) == FAKE_KEY


def test_check_key_wraps_a_401_with_the_sdk_error_as_cause(api):
    api.status = 401
    with pytest.raises(LLMError) as info:
        llm.check_key()
    assert isinstance(info.value.__cause__, anthropic.AuthenticationError)
    assert len(api.requests) == 1  # not retried


def test_check_key_without_a_key_sends_nothing(api, monkeypatch):
    monkeypatch.delenv("ANTHROPIC_API_KEY")
    with pytest.raises(MissingApiKey):
        llm.check_key()
    assert api.requests == []
