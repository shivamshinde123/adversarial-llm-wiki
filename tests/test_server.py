"""Contract tests for the desktop helper process (issue #24).

Most tests start the server as a real subprocess and drive it over its
pipes, exactly as the Electron main process will. ``sidecar_fakes.py``
replaces the OpenRouter connection, web search and page fetching, so no
test reaches the network or spends API credit.
"""

from __future__ import annotations

import hashlib
import json
import os
import queue
import re
import subprocess
import sys
import threading
import time
import tomllib
import uuid
from pathlib import Path

import pytest
from click.testing import CliRunner

from adversarial_wiki import server
from adversarial_wiki.cli import cli

REPO = Path(__file__).resolve().parent.parent
FAKES = Path(__file__).resolve().parent / "sidecar_fakes.py"
TIMEOUT = 60  # generous: Windows runners start Python slowly


class Sidecar:
    """A helper subprocess with helpers to send requests and read replies."""

    def __init__(self, cwd: Path, *, fake: bool = True, argv: list[str] | None = None,
                 env: dict[str, str] | None = None) -> None:
        if argv is None:
            argv = [str(FAKES)] if fake else ["-m", "adversarial_wiki.server"]
            argv = [*argv, "-vv"]  # debug logs, so the leak scans cover the most output
        full_env = dict(os.environ)
        # A key in the environment must be ignored by the helper.
        full_env["OPENROUTER_API_KEY"] = "env-key-that-must-not-be-used"
        full_env["ANTHROPIC_API_KEY"] = "sk-ant-env-key-that-must-not-be-used"
        full_env.pop("ADVERSARIAL_WIKI_MODEL", None)
        full_env.update(env or {})
        self.proc = subprocess.Popen(
            [sys.executable, "-I", *argv],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            cwd=cwd, env=full_env,
        )
        self.stdout_lines: list[bytes] = []
        self.stderr_chunks: list[bytes] = []
        self._messages: queue.Queue[dict] = queue.Queue()
        self.events: dict[object, list[dict]] = {}
        self._responses: dict[object, dict] = {}
        self._next_id = 0
        self._readers = [
            threading.Thread(target=self._read_stdout, daemon=True),
            threading.Thread(target=self._read_stderr, daemon=True),
        ]
        for t in self._readers:
            t.start()

    def _read_stdout(self) -> None:
        assert self.proc.stdout is not None
        for line in self.proc.stdout:
            self.stdout_lines.append(line)
            try:
                self._messages.put(json.loads(line))
            except ValueError:
                self._messages.put({"unparseable": line.decode("utf-8", "replace")})

    def _read_stderr(self) -> None:
        assert self.proc.stderr is not None
        for chunk in iter(lambda: self.proc.stderr.read(4096), b""):
            self.stderr_chunks.append(chunk)

    # -- sending ------------------------------------------------------------

    def send_raw(self, data: bytes) -> None:
        assert self.proc.stdin is not None
        self.proc.stdin.write(data)
        self.proc.stdin.flush()

    def send(self, method: str, params: dict | None = None, *, request_id: object = None) -> object:
        if request_id is None:
            self._next_id += 1
            request_id = self._next_id
        message: dict = {"id": request_id, "method": method}
        if params is not None:
            message["params"] = params
        self.send_raw(json.dumps(message).encode("utf-8") + b"\n")
        return request_id

    # -- receiving ----------------------------------------------------------

    def _pump(self, timeout: float) -> dict:
        message = self._messages.get(timeout=timeout)
        assert "unparseable" not in message, f"non-JSON on stdout: {message}"
        if "event" in message:
            self.events.setdefault(message["id"], []).append(message)
        else:
            self._responses[message["id"]] = message
        return message

    def wait(self, request_id: object, timeout: float = TIMEOUT) -> dict:
        """Return the response to ``request_id``, collecting events meanwhile."""
        deadline = time.monotonic() + timeout
        while request_id not in self._responses:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise AssertionError(f"no response to {request_id!r}; stderr:\n{self.stderr}")
            try:
                self._pump(remaining)
            except queue.Empty:
                continue
        return self._responses.pop(request_id)

    def wait_event(self, request_id: object, event: str, timeout: float = TIMEOUT) -> dict:
        deadline = time.monotonic() + timeout
        while True:
            for e in self.events.get(request_id, []):
                if e["event"] == event:
                    return e
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise AssertionError(f"no {event} event for {request_id!r}; stderr:\n{self.stderr}")
            try:
                self._pump(remaining)
            except queue.Empty:
                continue

    def call(self, method: str, params: dict | None = None) -> dict:
        return self.wait(self.send(method, params))

    def result(self, method: str, params: dict | None = None) -> dict:
        response = self.call(method, params)
        assert "result" in response, response
        return response["result"]

    def error(self, method: str, params: dict | None = None) -> dict:
        response = self.call(method, params)
        assert "error" in response, response
        return response["error"]

    # -- shutdown -----------------------------------------------------------

    @property
    def stderr(self) -> str:
        return b"".join(self.stderr_chunks).decode("utf-8", "replace")

    @property
    def stdout(self) -> bytes:
        return b"".join(self.stdout_lines)

    def close(self) -> int:
        """Close stdin, wait for exit, and return the exit code."""
        if self.proc.stdin and not self.proc.stdin.closed:
            self.proc.stdin.close()
        try:
            code = self.proc.wait(timeout=TIMEOUT)
        finally:
            if self.proc.poll() is None:
                self.proc.kill()
        for t in self._readers:
            t.join(TIMEOUT)
        return code


@pytest.fixture
def spawn(tmp_path):
    started: list[Sidecar] = []

    def _spawn(**kwargs) -> Sidecar:
        sidecar = Sidecar(tmp_path, **kwargs)
        started.append(sidecar)
        return sidecar

    yield _spawn
    for sidecar in started:
        if sidecar.proc.poll() is None:
            sidecar.close()


@pytest.fixture
def topics_dir(tmp_path) -> Path:
    return tmp_path / "topics"


def _configure(sc: Sidecar, topics_dir: Path, key: str = "sk-or-v1-test-key-0123456789", **extra) -> dict:
    return sc.result("configure", {"api_key": key, "topics_dir": str(topics_dir), **extra})


def _manual_topic(sc: Sidecar, name: str = "remote-work") -> None:
    sc.result("topics.create", {"topic": name, "mode": "manual"})
    sc.result("sources.add", {"topic": name, "side": "pro", "filename": "pro.md",
                              "content": "Remote work raises productivity."})
    sc.result("sources.add", {"topic": name, "side": "con", "filename": "con-notes.txt",
                              "content": "Remote work erodes collaboration."})


def assert_protocol_only(stdout: bytes) -> list[dict]:
    """Every stdout line is one protocol message; return them."""
    messages = []
    for raw in stdout.splitlines(keepends=True):
        assert raw.endswith(b"\n")
        message = json.loads(raw)
        assert isinstance(message, dict) and "id" in message, raw
        kinds = {"result", "error", "event"} & set(message)
        assert len(kinds) == 1, raw
        if "error" in message:
            assert set(message["error"]) == {"code", "message", "data"}, raw
        if "event" in message:
            assert set(message) == {"id", "event", "data"}, raw
        messages.append(message)
    return messages


# ---------------------------------------------------------------------------
# Handshake and entry points
# ---------------------------------------------------------------------------

def _pyproject_version() -> str:
    with open(REPO / "pyproject.toml", "rb") as f:
        return tomllib.load(f)["project"]["version"]


def test_hello_returns_protocol_and_package_version(spawn):
    sc = spawn(fake=False)
    response = sc.call("hello")
    assert response == {"id": 1, "result": {"protocol": 1, "version": _pyproject_version(), "fake": False}}
    assert sc.close() == 0
    assert_protocol_only(sc.stdout)


def test_serve_stdio_cli_entry_point_speaks_the_protocol(spawn):
    sc = spawn(argv=["-c", "from adversarial_wiki.cli import cli; cli()", "serve", "--stdio"])
    assert sc.result("hello") == {"protocol": 1, "version": _pyproject_version(), "fake": False}
    assert sc.close() == 0
    assert_protocol_only(sc.stdout)


def test_fake_mode_runs_compile_debate_and_lint_offline(spawn, topics_dir):
    # The packaged app's smoke test runs exactly this: the real server with
    # --fake, a placeholder key through configure, and no network at all.
    sc = spawn(argv=["-m", "adversarial_wiki.server", "--fake", "-vv"])
    assert sc.result("hello") == {"protocol": 1, "version": _pyproject_version(), "fake": True}
    _configure(sc, topics_dir, key="fake-mode-placeholder-key-000")
    sc.result("topics.create", {"topic": "smoke", "mode": "auto"})
    compiled = sc.wait(sc.send("compile.start", {"topic": "smoke", "mode": "auto"}))["result"]
    assert compiled["sides"] == {"pro": "compiled", "con": "compiled"}
    pages = sc.result("topics.get", {"topic": "smoke"})["sides"]["pro"]["pages"]
    assert "index.md" in pages and "alpha-concept.md" in pages
    debate = sc.wait(sc.send("debate.start", {"topic": "smoke", "question": "Is it worth it?"}))["result"]
    assert debate["debate"]["pro_argument"] == "Pro argues from [[alpha-concept]]."
    assert sc.result("lint.run", {"topic": "smoke"})["sides"]["pro"]["issues"] is not None
    assert sc.close() == 0
    assert "FAKE MODE" in sc.stderr
    assert "fake-mode-placeholder-key-000" not in sc.stderr
    assert_protocol_only(sc.stdout)


def test_fake_mode_cancel_stops_a_slow_fake_call(spawn, topics_dir):
    sc = spawn(argv=["-m", "adversarial_wiki.server", "--fake", "--fake-delay", "5"])
    _configure(sc, topics_dir, key="fake-mode-placeholder-key-000")
    job = sc.send("compile.start", {"topic": "slow", "mode": "auto"})
    sc.wait_event(job, "stage")
    started = time.monotonic()
    assert sc.result("job.cancel", {"job": job}) == {"job": job, "cancelling": True}
    assert sc.wait(job)["error"]["code"] == "cancelled"
    assert time.monotonic() - started < 5
    assert sc.close() == 0


@pytest.mark.parametrize("argv", [
    ["--fake-delay", "1"],              # delay without fake mode
    ["--fake", "--fake-delay", "61"],    # out of range
    ["--fake", "--fake-delay", "nan"],
])
def test_fake_delay_is_checked(argv):
    proc = subprocess.run(
        [sys.executable, "-I", "-m", "adversarial_wiki.server", *argv],
        stdin=subprocess.DEVNULL, capture_output=True, timeout=TIMEOUT,
    )
    assert proc.returncode == 2
    assert proc.stdout == b""


def test_fake_mode_is_off_by_default(tmp_path):
    srv, out = _in_process(tmp_path)
    srv.handle_line(b'{"id": 1, "method": "hello"}')
    assert out.messages()[-1]["result"]["fake"] is False


def test_serve_without_stdio_is_a_usage_error():
    result = CliRunner().invoke(cli, ["serve"])
    assert result.exit_code == 2
    assert "--stdio" in result.output


def test_existing_cli_commands_are_unchanged():
    result = CliRunner().invoke(cli, ["--help"])
    assert result.exit_code == 0
    for command in ("compile", "debate", "lint", "serve"):
        assert command in result.output


# ---------------------------------------------------------------------------
# Malformed input
# ---------------------------------------------------------------------------

MALFORMED = [
    (b'{"id": 1, "meth\n', None, "parse_error"),                         # truncated line
    (b"not json at all\n", None, "parse_error"),
    (b"\xff\xfe\xfa\n", None, "parse_error"),                            # not UTF-8
    (b'{"id": 1, "method": "hello", "params": NaN}\n', None, "parse_error"),
    (b"[" * 200000 + b"\n", None, "parse_error"),                        # too deeply nested
    (b"[1, 2, 3]\n", None, "invalid_request"),                          # non-object JSON
    (b'"hello"\n', None, "invalid_request"),
    (b"42\n", None, "invalid_request"),
    (b"null\n", None, "invalid_request"),
    (b'{"method": "hello"}\n', None, "invalid_request"),                # no id
    (b'{"id": true, "method": "hello"}\n', None, "invalid_request"),    # wrong id types
    (b'{"id": 1.5, "method": "hello"}\n', None, "invalid_request"),
    (b'{"id": {"a": 1}, "method": "hello"}\n', None, "invalid_request"),
    (b'{"id": "", "method": "hello"}\n', None, "invalid_request"),
    (b'{"id": 2, "method": 7}\n', 2, "invalid_request"),                # wrong method type
    (b'{"id": 3}\n', 3, "invalid_request"),
    (b'{"id": 4, "method": "hello", "extra": 1}\n', 4, "invalid_request"),
    (b'{"id": 5, "method": "hello", "params": [1]}\n', 5, "invalid_params"),
    (b'{"id": 6, "method": "no.such.method"}\n', 6, "method_not_found"),
    (b'{"id": 7, "method": "topics.get"}\n', 7, "invalid_params"),      # missing param
    (b'{"id": 8, "method": "topics.get", "params": {"topic": 5}}\n', 8, "invalid_params"),
    (b'{"id": 9, "method": "topics.get", "params": {"topic": "x", "bogus": 1}}\n', 9, "invalid_params"),
    (b'{"id": 10, "method": "hello", "params": {"x": 1}}\n', 10, "invalid_params"),
    (b'{"id": 11, "method": "compile.start", "params": {"topic": "t", "mode": "fast"}}\n',
     11, "invalid_params"),
    (b'{"id": 12, "method": "job.cancel", "params": {"job": false}}\n', 12, "invalid_params"),
    (b'{"id": 13, "method": "configure", "params": {"topics_dir": "relative/dir"}}\n',
     13, "invalid_params"),
    (b'{"id": 14, "method": "configure", "params": {"model": "bad model!"}}\n', 14, "invalid_params"),
    (b'{"id": 15, "method": "configure", "params": {"api_key": "too-short"}}\n', 15, "invalid_params"),
    (b'{"id": 16, "method": "configure", "params": {"api_key": "sk-or-v1-\\"quote-0123456789"}}\n',
     16, "invalid_params"),
]


def test_malformed_input_gets_structured_errors_and_server_keeps_running(spawn):
    sc = spawn(fake=False)
    for line, expected_id, code in MALFORMED:
        sc.send_raw(line)
        message = sc._pump(TIMEOUT)
        assert message.get("id") == expected_id, (line[:60], message)
        assert message["error"]["code"] == code, (line[:60], message)
        assert isinstance(message["error"]["message"], str) and message["error"]["message"]
        assert isinstance(message["error"]["data"], dict)
    assert sc.result("hello")["protocol"] == 1
    # Blank lines are ignored; a final line without a newline is still read.
    sc.send_raw(b"\n   \n")
    sc.send_raw(b'{"id": "last", "method": "hello"}')
    sc.proc.stdin.close()
    assert sc.wait("last")["result"]["protocol"] == 1
    assert sc.close() == 0
    assert_protocol_only(sc.stdout)


def test_huge_line_is_discarded_with_an_error_and_server_keeps_running(spawn):
    sc = spawn(fake=False)
    huge = b'{"id": 1, "method": "hello", "params": {"pad": "' + b"x" * (server.MAX_LINE_BYTES + 10) + b'"}}\n'
    writer = threading.Thread(target=sc.send_raw, args=(huge,))
    writer.start()
    message = sc._pump(TIMEOUT)
    writer.join(TIMEOUT)
    assert message["id"] is None
    assert message["error"]["code"] == "invalid_request"
    assert "longer than" in message["error"]["message"]
    assert sc.result("hello")["protocol"] == 1
    assert sc.close() == 0


def test_string_request_ids_are_echoed(spawn):
    sc = spawn(fake=False)
    sc.send("hello", request_id="req-\u00e9")
    assert sc.wait("req-\u00e9")["result"]["protocol"] == 1
    sc.close()
    # Output is ASCII-only JSON, so it is the same on every code page.
    sc.stdout.decode("ascii")


# ---------------------------------------------------------------------------
# Secrets and stdout hygiene
# ---------------------------------------------------------------------------

def _fresh_key() -> str:
    return f"sk-or-v1-{uuid.uuid4().hex}{uuid.uuid4().hex}"


@pytest.mark.parametrize("mode, code", [
    ("auth", "invalid_api_key"),
    ("network", "network_error"),
    ("server", "llm_error"),
    ("midstream", "llm_error"),
])
def test_api_key_never_appears_in_stdout_stderr_or_errors(spawn, topics_dir, tmp_path, mode, code):
    key = _fresh_key()
    record = tmp_path / "calls.jsonl"
    sc = spawn(env={"FAKE_LLM_MODE": mode, "FAKE_STRAY_OUTPUT": "1", "FAKE_RECORD": str(record)})
    configured = _configure(sc, topics_dir, key=key)
    assert configured["api_key_configured"] is True
    assert key not in json.dumps(configured)
    # A rejected key is not echoed either.
    bad = sc.error("configure", {"api_key": f"{key} with spaces"})
    assert bad["code"] == "invalid_params"
    _manual_topic(sc)
    error = sc.wait(sc.send("compile.start", {"topic": "remote-work", "mode": "manual"}))["error"]
    assert error["code"] == code
    # Upstream error text (which held the key) never reaches the message.
    assert key not in error["message"] and "[redacted]" not in error["message"]
    if mode == "server":
        assert error["data"] == {"status": 500}
    if mode == "midstream":
        assert error["data"] == {"status": 502}
    assert sc.close() == 0

    # The fake connection really received the configured key, not the env key.
    calls = [json.loads(line) for line in record.read_text().splitlines()]
    assert calls and {c["key_sha256"] for c in calls} == {hashlib.sha256(key.encode()).hexdigest()}
    assert key.encode() not in sc.stdout
    assert key not in sc.stderr
    assert key[8:40] not in sc.stderr  # no partial echo either
    assert "stray print from a library: [redacted]" in sc.stderr
    assert "env-key-that-must-not-be-used" not in sc.stderr


def test_missing_key_is_reported_and_environment_key_is_ignored(spawn, topics_dir):
    sc = spawn()
    sc.result("configure", {"topics_dir": str(topics_dir)})
    _manual_topic(sc)
    error = sc.wait(sc.send("compile.start", {"topic": "remote-work", "mode": "manual"}))["error"]
    assert error["code"] == "missing_api_key"
    assert sc.close() == 0


def test_stdout_carries_protocol_only_even_with_stray_prints(spawn, topics_dir):
    sc = spawn(env={"FAKE_STRAY_OUTPUT": "1"})
    _configure(sc, topics_dir)
    _manual_topic(sc)
    response = sc.wait(sc.send("compile.start", {"topic": "remote-work", "mode": "manual"}))
    assert response["result"]["sides"] == {"pro": "compiled", "con": "compiled"}
    assert sc.close() == 0
    assert_protocol_only(sc.stdout)
    assert b"stray" not in sc.stdout
    assert "stray write to fd 1" in sc.stderr
    assert "stray print from a library" in sc.stderr


# ---------------------------------------------------------------------------
# Jobs: progress, cancel, one job per topic
# ---------------------------------------------------------------------------

def test_manual_compile_debate_and_lint_round_trip(spawn, topics_dir, tmp_path):
    record = tmp_path / "calls.jsonl"
    sc = spawn(env={"FAKE_RECORD": str(record)})
    configured = _configure(sc, topics_dir, model="test-author/model-1.0:beta")
    assert configured == {"api_key_configured": True, "model": "test-author/model-1.0:beta",
                          "topics_dir": str(topics_dir)}
    _manual_topic(sc)

    job = sc.send("compile.start", {"topic": "remote-work", "mode": "manual"})
    result = sc.wait(job)["result"]
    assert result == {"topic": "remote-work", "mode": "manual",
                      "sides": {"pro": "compiled", "con": "compiled"},
                      "compiled": {"pro": True, "con": True}}
    kinds = {e["event"] for e in sc.events[job]}
    assert {"stage", "progress"} <= kinds
    assert all(e["id"] == job for e in sc.events[job])
    progress = [e["data"] for e in sc.events[job] if e["event"] == "progress"]
    assert {"name": "compile", "current": 5, "total": 5, "side": "con"} in progress

    topic = sc.result("topics.get", {"topic": "remote-work"})
    assert topic["mode"] == "manual" and topic["busy"] is False
    assert "index.md" in topic["sides"]["pro"]["pages"]
    assert topic["sides"]["con"]["sources"] == [{"filename": "con-notes.txt", "size": 33}]
    listing = sc.result("topics.list")
    assert [t["name"] for t in listing["topics"]] == ["remote-work"]
    assert listing["topics"][0]["compiled"] == {"pro": True, "con": True}

    lint = sc.result("lint.run", {"topic": "remote-work"})
    assert set(lint["sides"]) == {"pro", "con"}
    assert lint["passed"] == all(s["passed"] for s in lint["sides"].values())

    start = sc.send("debate.start", {"topic": "remote-work", "question": "Should we go remote?"})
    debate = sc.wait(start)["result"]["debate"]
    assert debate["debate_id"] == "should-we-go-remote"
    assert debate["next_round"] == 2 and debate["status"] == "open"
    assert "Before You Decide" in debate["latest_questions"]
    assert [e["data"]["name"] for e in sc.events[start] if e["event"] == "stage"][:1] == ["retrieve"]

    answer = sc.wait(sc.send("debate.answer", {"topic": "remote-work", "debate_id": debate["debate_id"],
                                               "answer": "Five years; small budget."}))
    updated = answer["result"]["debate"]
    assert updated["next_round"] == 3
    assert updated["rounds"][0]["answer"] == "Five years; small budget."

    debates = sc.result("debate.list", {"topic": "remote-work"})["debates"]
    assert [(d["debate_id"], d["rounds"], d["resumable"]) for d in debates] == [
        ("should-we-go-remote", 1, True)]
    got = sc.result("debate.get", {"topic": "remote-work", "debate_id": "should-we-go-remote"})
    assert "## Round 2" in got["output"] and got["debate"]["rounds"] == updated["rounds"]
    assert sc.error("debate.get", {"topic": "remote-work", "debate_id": "../x"})["code"] == "debate_not_found"
    assert sc.close() == 0

    assert {json.loads(line)["model"] for line in record.read_text().splitlines()} == {"test-author/model-1.0:beta"}
    assert_protocol_only(sc.stdout)


def test_job_cancel_stops_a_running_job_at_the_next_checkpoint(spawn, topics_dir):
    sc = spawn(env={"FAKE_LLM_DELAY": "2"})
    _configure(sc, topics_dir)
    _manual_topic(sc)
    job = sc.send("compile.start", {"topic": "remote-work", "mode": "manual"}, request_id="compile-1")
    sc.wait_event(job, "progress")  # the first LLM call is under way

    started = time.monotonic()
    assert sc.result("job.cancel", {"job": "compile-1"}) == {"job": "compile-1", "cancelling": True}
    response = sc.wait(job)
    assert response["error"]["code"] == "cancelled"
    assert time.monotonic() - started < 10
    # The cancelled compile left no wiki behind, and the topic is free again.
    topic = sc.result("topics.get", {"topic": "remote-work"})
    assert topic["compiled"] == {"pro": False, "con": False} and topic["busy"] is False
    assert sc.error("job.cancel", {"job": "compile-1"})["code"] == "job_not_found"
    assert sc.close() == 0


def test_second_job_on_a_busy_topic_returns_topic_busy(spawn, topics_dir):
    sc = spawn(env={"FAKE_LLM_DELAY": "2"})
    _configure(sc, topics_dir)
    _manual_topic(sc)
    _manual_topic(sc, "other-topic")
    first = sc.send("compile.start", {"topic": "remote-work", "mode": "manual"})

    busy = sc.error("compile.start", {"topic": "remote-work", "mode": "manual"})
    assert busy["code"] == "topic_busy"
    assert busy["data"] == {"topic": "remote-work", "job": first, "method": "compile.start"}
    # Same topic in another letter case is the same folder on Windows.
    assert sc.error("compile.start", {"topic": "Remote-Work", "mode": "manual"})["code"] == "topic_busy"
    assert sc.error("sources.remove", {"topic": "remote-work", "side": "pro",
                                       "filename": "pro.md"})["code"] == "topic_busy"
    assert sc.result("topics.get", {"topic": "remote-work"})["busy"] is True

    # Other topics are not blocked.
    other = sc.send("compile.start", {"topic": "other-topic", "mode": "manual"})
    sc.wait_event(other, "stage")
    sc.result("job.cancel", {"job": other})
    sc.result("job.cancel", {"job": first})
    assert sc.wait(first)["error"]["code"] == "cancelled"
    assert sc.wait(other)["error"]["code"] == "cancelled"
    assert sc.close() == 0


def test_closing_stdin_cancels_running_jobs_and_exits(spawn, topics_dir):
    sc = spawn(env={"FAKE_LLM_DELAY": "30"})
    _configure(sc, topics_dir)
    _manual_topic(sc)
    job = sc.send("compile.start", {"topic": "remote-work", "mode": "manual"})
    sc.wait_event(job, "progress")
    started = time.monotonic()
    assert sc.close() == 0
    assert time.monotonic() - started < server.SHUTDOWN_GRACE_SECONDS + 10


# ---------------------------------------------------------------------------
# Error mapping for compiles
# ---------------------------------------------------------------------------

def test_rate_limit_maps_to_rate_limited(spawn, topics_dir):
    sc = spawn(env={"FAKE_LLM_MODE": "rate"})
    _configure(sc, topics_dir)
    error = sc.wait(sc.send("compile.start", {"topic": "t", "mode": "auto"}))["error"]
    assert error["code"] == "rate_limited"
    assert error["data"] == {"status": 429, "retry_after": 7}
    assert sc.close() == 0


def test_zero_search_results_maps_to_no_search_results(spawn, topics_dir):
    sc = spawn(env={"FAKE_SEARCH": "empty"})
    _configure(sc, topics_dir)
    response = sc.wait(sc.send("compile.start", {"topic": "t", "mode": "auto",
                                                 "pro_stance": "it helps", "con_stance": None}))
    assert response["error"]["code"] == "no_search_results"
    assert response["error"]["data"] == {"sides": {"pro": "no_search_results", "con": "no_search_results"}}
    assert sc.close() == 0


def test_auto_compile_succeeds_with_fake_search(spawn, topics_dir):
    sc = spawn()
    _configure(sc, topics_dir)
    response = sc.wait(sc.send("compile.start", {"topic": "t", "mode": "auto"}))
    assert response["result"]["sides"] == {"pro": "compiled", "con": "compiled"}
    assert (topics_dir / "t" / "wiki" / "pro" / "sources.json").is_file()
    assert sc.result("topics.get", {"topic": "t"})["mode"] == "auto"
    assert sc.close() == 0


def test_manual_compile_without_sources_and_debate_before_compile(spawn, topics_dir):
    sc = spawn()
    _configure(sc, topics_dir)
    sc.result("topics.create", {"topic": "empty", "mode": "manual"})
    error = sc.wait(sc.send("compile.start", {"topic": "empty", "mode": "manual"}))["error"]
    assert error["code"] == "no_sources"
    assert sc.error("debate.start", {"topic": "empty", "question": "Q?"})["code"] == "wiki_not_compiled"
    assert sc.error("debate.start", {"topic": "missing", "question": "Q?"})["code"] == "topic_not_found"
    assert sc.error("compile.start", {"topic": "empty", "mode": "manual",
                                      "pro_stance": "x"})["code"] == "invalid_params"
    assert sc.close() == 0


# ---------------------------------------------------------------------------
# Topics and sources
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("name", ["CON", "nul", "Aux", "PRN.txt", "com1", "LPT9.md", "conin$"])
def test_topics_create_rejects_windows_reserved_names(name, tmp_path):
    srv, out = _in_process(tmp_path)
    srv.handle_line(json.dumps({"id": 1, "method": "topics.create",
                                "params": {"topic": name, "mode": "manual"}}).encode())
    error = out.messages()[-1]["error"]
    assert error["code"] == "invalid_topic_name"
    assert "reserved by Windows" in error["message"]
    assert not (tmp_path / "topics").exists()


def test_topics_create_rejects_reserved_and_unsafe_names_over_the_pipe(spawn, topics_dir):
    sc = spawn(fake=False)
    sc.result("configure", {"topics_dir": str(topics_dir)})
    for name in ["CON", "lpt1.md", "../escape", "a/b", "a\\b", "", "trailing.", "bad:name"]:
        assert sc.error("topics.create", {"topic": name, "mode": "manual"})["code"] == "invalid_topic_name", name
    created = sc.result("topics.create", {"topic": "Remote Work", "mode": "auto"})
    assert created == {"name": "Remote Work", "mode": None, "compiled": {"pro": False, "con": False},
                       "last_compiled": None, "debates": 0, "busy": False}
    assert sc.error("topics.create", {"topic": "Remote Work", "mode": "auto"})["code"] == "topic_exists"
    assert sc.error("topics.create", {"topic": "remote work", "mode": "auto"})["code"] == "topic_exists"
    assert sc.error("topics.get", {"topic": "nope"})["code"] == "topic_not_found"
    assert sc.close() == 0
    assert not (topics_dir.parent / "escape").exists()


def test_sources_add_and_remove_validate_names_and_content(spawn, topics_dir):
    sc = spawn(fake=False)
    sc.result("configure", {"topics_dir": str(topics_dir)})
    sc.result("topics.create", {"topic": "t", "mode": "manual"})
    base = {"topic": "t", "side": "pro"}
    for filename in [".hidden.md", "x.exe", "con.md", "a/b.md", "..", "nul.txt", "x.md ", "x?.md"]:
        error = sc.error("sources.add", {**base, "filename": filename, "content": "x"})
        assert error["code"] == "invalid_params" and error["data"] == {"param": "filename"}, filename
    assert sc.error("sources.add", {**base, "side": "middle", "filename": "a.md",
                                    "content": "x"})["code"] == "invalid_params"
    url_error = sc.error("sources.add", {**base, "filename": "links.url",
                                         "content": "https://ok.example\nfile:///etc/passwd\n"})
    assert url_error["code"] == "invalid_params" and "Line 2" in url_error["message"]

    added = sc.result("sources.add", {**base, "filename": "links.url",
                                      "content": "# comment\nhttps://ok.example/page\n"})
    assert added == {"topic": "t", "side": "pro", "filename": "links.url", "size": 34}
    duplicate = {**base, "filename": "links.url", "content": "https://other.example\n"}
    assert sc.error("sources.add", duplicate)["code"] == "source_exists"
    sc.result("sources.add", {**base, "filename": "links.url", "content": "", "replace": True})
    assert (topics_dir / "t" / "raw" / "pro" / "links.url").read_text() == ""

    assert sc.result("sources.remove", {**base, "filename": "links.url"})["removed"] is True
    assert sc.error("sources.remove", {**base, "filename": "links.url"})["code"] == "source_not_found"
    assert sc.close() == 0


# ---------------------------------------------------------------------------
# Wiki pages (topic library and wiki browser; issue #28)
# ---------------------------------------------------------------------------

def _cli_shaped_topic(topics_dir: Path) -> Path:
    """A manual topic laid out exactly as `adversarial-wiki compile --manual` writes it."""
    topic_dir = topics_dir / "cli-topic"
    for side in ("pro", "con"):
        (topic_dir / "raw" / side).mkdir(parents=True)
        wiki = topic_dir / "wiki" / side
        wiki.mkdir(parents=True)
        (wiki / "index.md").write_text(f"# cli-topic — {side.capitalize()} Wiki Index\n\n## [[remote-pay]]\n\nSummary.\n",
                                       encoding="utf-8")
        (wiki / "remote-pay.md").write_text("---\naliases:\n  - \"Remote Pay\"\ncompiled: 2026-04-08\nmode: manual\n---\n"
                                            "# Remote Pay\n\nBody <script>alert(1)</script>\n", encoding="utf-8")
        (wiki / "log.md").write_text("# Compilation Log\n", encoding="utf-8")
    return topic_dir


def test_wiki_read_returns_pages_of_a_cli_shaped_topic(spawn, topics_dir):
    topic_dir = _cli_shaped_topic(topics_dir)
    stamp = 1_767_000_000  # 2025-12-29T09:20:00Z
    os.utime(topic_dir / "wiki" / "pro" / "index.md", (stamp, stamp))
    os.utime(topic_dir / "wiki" / "con" / "index.md", (stamp - 60, stamp - 60))
    sc = spawn(fake=False)
    sc.result("configure", {"topics_dir": str(topics_dir)})

    listed = sc.result("topics.list")["topics"]
    assert [(t["name"], t["mode"], t["last_compiled"]) for t in listed] == [
        ("cli-topic", "manual", "2025-12-29T09:20:00Z"),
    ]
    info = sc.result("topics.get", {"topic": "cli-topic"})
    assert info["last_compiled"] == "2025-12-29T09:20:00Z"
    assert info["sides"]["con"]["pages"] == ["index.md", "log.md", "remote-pay.md"]

    page = sc.result("wiki.read", {"topic": "cli-topic", "side": "con", "page": "remote-pay.md"})
    assert set(page) == {"topic", "side", "page", "content", "modified"}
    assert page["content"].startswith("---\naliases:")
    assert "<script>alert(1)</script>" in page["content"]  # returned as data; the app sanitizes it
    assert re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", page["modified"])
    assert sc.result("wiki.read", {"topic": "cli-topic", "side": "pro", "page": "log.md"})["content"] == \
        "# Compilation Log\n"
    assert sc.close() == 0


def test_wiki_read_refuses_paths_symlinks_and_missing_pages(spawn, topics_dir, tmp_path):
    topic_dir = _cli_shaped_topic(topics_dir)
    secret = tmp_path / "secret.md"
    secret.write_text("outside the topics folder", encoding="utf-8")
    wiki = topic_dir / "wiki" / "pro"
    linked = True
    try:
        (wiki / "linked.md").symlink_to(secret)
    except OSError:  # Windows without symlink rights
        linked = False
    (wiki / "folder.md").mkdir()
    sc = spawn(fake=False)
    sc.result("configure", {"topics_dir": str(topics_dir)})
    base = {"topic": "cli-topic", "side": "pro"}

    for page in ["../../../secret.md", "..", "a/b.md", "a\\b.md", ".hidden.md", "con.md", "notes.txt",
                 "x?.md", "", " index.md"]:
        error = sc.error("wiki.read", {**base, "page": page})
        assert error["code"] == "invalid_params" and error["data"] == {"param": "page"}, page
    assert sc.error("wiki.read", {**base, "side": "both", "page": "index.md"})["code"] == "invalid_params"
    missing = sc.error("wiki.read", {**base, "page": "nope.md"})
    assert missing["code"] == "page_not_found" and missing["data"] == {"page": "nope.md", "side": "pro"}
    assert sc.error("wiki.read", {**base, "page": "folder.md"})["code"] == "page_not_found"
    if linked:
        assert sc.error("wiki.read", {**base, "page": "linked.md"})["code"] == "page_not_found"
        # A wiki folder that is a link out of the topics folder is not followed either.
        outside = tmp_path / "outside-wiki"
        outside.mkdir()
        (outside / "index.md").write_text("outside the topics folder", encoding="utf-8")
        con_wiki = topic_dir / "wiki" / "con"
        for page in con_wiki.iterdir():
            page.unlink()
        con_wiki.rmdir()
        con_wiki.symlink_to(outside, target_is_directory=True)
        assert sc.error("wiki.read", {**base, "side": "con", "page": "index.md"})["code"] == "page_not_found"
        escape = tmp_path / "escape" / "pro"
        escape.mkdir(parents=True)
        (escape / "secret.md").write_text("outside the topics folder", encoding="utf-8")
        (topic_dir / "wiki").rename(topic_dir / "wiki-real")
        (topic_dir / "wiki").symlink_to(escape.parent, target_is_directory=True)
        assert sc.error("wiki.read", {**base, "page": "secret.md"})["code"] == "page_not_found"
    assert sc.error("wiki.read", {"topic": "nope", "side": "pro", "page": "index.md"})["code"] == "topic_not_found"
    assert sc.error("wiki.read", {"topic": "CON", "side": "pro", "page": "index.md"})["code"] == \
        "invalid_topic_name"
    assert b"outside the topics folder" not in sc.stdout
    assert sc.close() == 0


def test_wiki_read_refuses_oversized_pages_and_replaces_bad_bytes(tmp_path, monkeypatch):
    srv, out = _in_process(tmp_path)
    wiki = _cli_shaped_topic(tmp_path / "topics") / "wiki" / "pro"
    (wiki / "bytes.md").write_bytes(b"ok \xff\xfe end")
    monkeypatch.setattr(server, "MAX_PAGE_BYTES", 8)
    request = {"id": 1, "method": "wiki.read", "params": {"topic": "cli-topic", "side": "pro", "page": "bytes.md"}}
    srv.handle_line(json.dumps(request).encode())
    assert out.messages()[-1]["error"]["code"] == "io_error"
    monkeypatch.setattr(server, "MAX_PAGE_BYTES", 4 * 1024 * 1024)
    srv.handle_line(json.dumps({**request, "id": 2}).encode())
    assert out.messages()[-1]["result"]["content"] == "ok \ufffd\ufffd end"


# ---------------------------------------------------------------------------
# In-process unit tests
# ---------------------------------------------------------------------------

class _Capture:
    def __init__(self) -> None:
        self.data = b""

    def write(self, b: bytes) -> int:
        self.data += b
        return len(b)

    def flush(self) -> None:
        pass

    def messages(self) -> list[dict]:
        return [json.loads(line) for line in self.data.splitlines()]


def _in_process(tmp_path: Path) -> tuple[server.Server, _Capture]:
    out = _Capture()
    redactor = server.Redactor()
    srv = server.Server(server.MessageWriter(out, redactor), redactor)  # type: ignore[arg-type]
    srv.handle_line(json.dumps({"id": 0, "method": "configure",
                                "params": {"topics_dir": str(tmp_path / "topics")}}).encode())
    return srv, out


# ---------------------------------------------------------------------------
# key.check (Settings "Test key"; issue #27)
# ---------------------------------------------------------------------------

def test_key_check_gets_the_key_endpoint_once_with_the_configured_key(spawn, topics_dir, tmp_path):
    key = _fresh_key()
    record = tmp_path / "calls.jsonl"
    sc = spawn(env={"FAKE_RECORD": str(record)})
    _configure(sc, topics_dir, key=key, model="test-author/model-1.0")
    assert sc.result("key.check") == {"valid": True, "model": "test-author/model-1.0"}
    assert sc.close() == 0
    calls = [json.loads(line) for line in record.read_text().splitlines()]
    # GET /key generates nothing, so the check costs nothing.
    assert calls == [{
        "method": "GET",
        "url": "https://openrouter.ai/api/v1/key",
        "timeout": 15.0,
        "key_sha256": hashlib.sha256(key.encode()).hexdigest(),
    }]


@pytest.mark.parametrize("mode, code, data", [
    ("auth", "invalid_api_key", {"status": 401}),
    ("network", "network_error", {"timeout": False}),
    ("timeout", "network_error", {"timeout": True}),
    ("rate", "rate_limited", {"status": 429, "retry_after": 7}),
    ("server", "llm_error", {"status": 500}),
])
def test_key_check_maps_failures_and_never_echoes_the_key(spawn, topics_dir, mode, code, data):
    key = _fresh_key()
    sc = spawn(env={"FAKE_LLM_MODE": mode, "FAKE_STRAY_OUTPUT": "1"})
    _configure(sc, topics_dir, key=key)
    error = sc.error("key.check")
    assert (error["code"], error["data"]) == (code, data)
    assert sc.close() == 0
    assert key.encode() not in sc.stdout
    assert key not in sc.stderr


def test_key_check_without_a_key_is_missing_api_key(spawn, topics_dir, tmp_path):
    record = tmp_path / "calls.jsonl"
    sc = spawn(env={"FAKE_RECORD": str(record)})
    sc.result("configure", {"topics_dir": str(topics_dir)})
    assert sc.error("key.check")["code"] == "missing_api_key"
    # Removing the key again (null) goes back to no key.
    _configure(sc, topics_dir)
    sc.result("configure", {"api_key": None})
    assert sc.error("key.check")["code"] == "missing_api_key"
    assert sc.error("key.check", {"api_key": "sk-or-v1-nope-0123456789abc"})["code"] == "invalid_params"
    assert sc.close() == 0
    assert not record.exists()  # nothing was sent anywhere


def test_configure_refuses_an_anthropic_key_without_echoing_it(spawn, topics_dir, tmp_path):
    record = tmp_path / "calls.jsonl"
    sc = spawn(env={"FAKE_RECORD": str(record)})
    anthropic_key = f"sk-ant-api03-{uuid.uuid4().hex}{uuid.uuid4().hex}"
    error = sc.error("configure", {"api_key": anthropic_key, "topics_dir": str(topics_dir)})
    assert error["code"] == "invalid_params"
    assert "Anthropic keys no longer work" in error["message"]
    assert anthropic_key not in json.dumps(error)
    # Nothing changed: there is still no key, and nothing was sent anywhere.
    sc.result("configure", {"topics_dir": str(topics_dir)})
    assert sc.error("key.check")["code"] == "missing_api_key"
    assert sc.close() == 0
    assert anthropic_key.encode() not in sc.stdout
    assert anthropic_key not in sc.stderr
    assert not record.exists()


@pytest.mark.parametrize("model, ok", [
    ("anthropic/claude-opus-4.6", True),
    ("openai/gpt-test:free", True),
    ("~openai/gpt-sol-latest", True),
    ("openrouter/auto", True),
    ("/leading-slash", False),
    ("has space/model", False),
    ("a" * 129, False),
])
def test_configure_accepts_openrouter_model_ids(model, ok):
    assert bool(server._MODEL_RE.fullmatch(model)) is ok


def test_key_check_works_in_fake_mode(spawn, topics_dir):
    sc = spawn(argv=["-m", "adversarial_wiki.server", "--fake"])
    _configure(sc, topics_dir, key="fake-mode-placeholder-key-000")
    assert sc.result("key.check") == {"valid": True, "model": "anthropic/claude-opus-4.6"}
    assert sc.close() == 0


def test_read_lines_discards_over_long_lines_and_keeps_a_final_partial_line():
    import io

    stream = io.BytesIO(b"short\n" + b"y" * 50 + b"\nok\nlast")
    assert list(server._read_lines(stream, 10)) == [b"short\n", None, b"ok\n", b"last"]


def test_redactor_blanks_every_key_it_has_seen():
    redact = server.Redactor()
    redact.add("first-key")
    redact.add("second-key")
    assert redact("a first-key b second-key") == "a [redacted] b [redacted]"


def test_error_mapping_for_typed_exceptions():
    from adversarial_wiki import errors

    forbidden = errors.LLMError("OpenRouter refused the request (403).", status=403)
    timeout = errors.LLMError("OpenRouter did not answer in time.", kind="network", timeout=True)
    auth = errors.LLMError("rejected", kind="auth", status=401)
    rate = errors.LLMError("slow", kind="rate_limit", status=429, retry_after=9)
    cases = [
        (errors.Cancelled(), "cancelled"),
        (errors.MissingApiKey("x"), "missing_api_key"),
        (forbidden, "llm_error"),
        (timeout, "network_error"),
        (auth, "invalid_api_key"),
        (rate, "rate_limited"),
        (errors.LLMError("no text"), "llm_error"),
        (errors.InvalidTopicName("bad"), "invalid_topic_name"),
        (errors.TopicLocked("held"), "topic_busy"),
        (errors.TopicNotFound("gone"), "topic_not_found"),
        (errors.WikiNotCompiled("no"), "wiki_not_compiled"),
        (errors.WikiSwapError("swap"), "wiki_swap_failed"),
        (errors.DebateNotFound("d"), "debate_not_found"),
        (errors.DebateStateError("s"), "debate_state"),
        (errors.WikiError("w"), "wiki_error"),
        (PermissionError("denied"), "io_error"),
        (RuntimeError("boom"), "internal"),
    ]
    for exc, code in cases:
        assert server.error_from_exception(exc).code == code, exc
    assert server.error_from_exception(forbidden).data == {"status": 403}
    assert server.error_from_exception(forbidden).message == "OpenRouter refused the request (403)."
    assert server.error_from_exception(timeout).data == {"timeout": True}
    assert server.error_from_exception(auth).data == {"status": 401}
    assert "OpenRouter rejected the API key" in server.error_from_exception(auth).message
    assert server.error_from_exception(rate).data == {"status": 429, "retry_after": 9}
    assert server.error_from_exception(errors.LLMError("no text")).data == {}
    # Internal errors never expose the exception text.
    assert "boom" not in server.error_from_exception(RuntimeError("boom")).message


def test_internal_errors_are_answered_and_the_server_keeps_running(tmp_path, monkeypatch):
    srv, out = _in_process(tmp_path)

    def explode(request_id, params):
        raise RuntimeError("unexpected")

    monkeypatch.setitem(srv._methods, "hello", explode)
    srv.handle_line(b'{"id": 1, "method": "hello"}')
    srv.handle_line(b'{"id": 2, "method": "topics.list"}')
    last_two = out.messages()[-2:]
    assert last_two[0]["error"]["code"] == "internal"
    assert last_two[1]["result"]["topics"] == []


# ---------------------------------------------------------------------------
# The protocol document matches the implementation
# ---------------------------------------------------------------------------

DOC = REPO / "docs" / "sidecar-protocol.md"


def test_protocol_doc_lists_exactly_the_implemented_methods():
    text = DOC.read_text(encoding="utf-8")
    documented = set(re.findall(r"^### `([a-z]+(?:\.[a-z]+)?)`", text, flags=re.MULTILINE))
    srv = server.Server(server.MessageWriter(_Capture(), server.Redactor()), server.Redactor())  # type: ignore[arg-type]
    assert documented == set(srv.methods)


def test_protocol_doc_lists_exactly_the_implemented_error_codes():
    text = DOC.read_text(encoding="utf-8")
    section = text.split("## Error codes", 1)[1].split("\n## ", 1)[0]
    documented = set(re.findall(r"^\| `([a-z_]+)` \|", section, flags=re.MULTILINE))
    implemented = {
        value for name, value in vars(server).items()
        if name.isupper() and isinstance(value, str) and re.fullmatch(r"[a-z_]+", value)
    }
    assert documented == implemented


def test_protocol_doc_states_the_protocol_version_and_limits():
    text = DOC.read_text(encoding="utf-8")
    assert f"Protocol version: **{server.PROTOCOL_VERSION}**" in text
    assert f"{server.MAX_LINE_BYTES // (1024 * 1024)} MiB" in text
    assert f"{server.MAX_SOURCE_BYTES // (1024 * 1024)} MiB" in text
