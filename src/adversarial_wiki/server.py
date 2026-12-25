"""Desktop helper process: the core library over newline-delimited JSON on stdio.

The Electron main process spawns ``python -m adversarial_wiki.server`` (or
``adversarial-wiki serve --stdio``) and is its only client. Each line on
stdin is one request; each line on stdout is one response or event. There
is no network listener, port or auth token: the pipes are private to the
two processes. ``docs/sidecar-protocol.md`` is the full specification of
protocol version :data:`PROTOCOL_VERSION`.

Message shapes::

    request   {"id": 7, "method": "topics.list", "params": {}}
    response  {"id": 7, "result": {...}}
              {"id": 7, "error": {"code": "topic_busy", "message": "...", "data": {}}}
    event     {"id": 7, "event": "stage", "data": {...}}

Long-running methods (``compile.start``, ``debate.start``,
``debate.answer``) run as jobs on worker threads. A job is identified by
the ``id`` of the request that started it: its progress events carry that
id, and its single response arrives when the job ends. ``job.cancel`` sets
the job's cancel token; the job stops at its next checkpoint and its
request is answered with a ``cancelled`` error. Only one job per topic runs
at a time; a second one gets ``topic_busy``.

Output hygiene, enforced by :func:`run`:

- stdout carries protocol messages only. The real stdout file descriptor is
  duplicated for the protocol, then descriptor 1 and ``sys.stdout`` are
  pointed at stderr, so a stray ``print`` or a C library writing to fd 1
  lands in the log instead of corrupting the stream.
- Logs go to stderr. The API key given to ``configure`` is held in memory
  only, and every byte written to stdout or stderr passes through a filter
  that replaces it with ``[redacted]``. It is never echoed in results or
  error payloads. ``OPENROUTER_API_KEY`` from the environment is ignored
  (removed at start-up): the desktop app supplies the key explicitly.
"""

from __future__ import annotations

import argparse
import io
import json
import logging
import os
import re
import sys
import threading
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, BinaryIO, TextIO

from adversarial_wiki.errors import (
    Cancelled,
    DebateNotFound,
    DebateStateError,
    InvalidTopicName,
    LLMError,
    MissingApiKey,
    TopicLocked,
    TopicNotFound,
    WikiError,
    WikiNotCompiled,
    WikiSwapError,
)
from adversarial_wiki.reporting import CancelToken
from adversarial_wiki.utils import (
    _WINDOWS_FORBIDDEN_CHARS,
    _WINDOWS_RESERVED_NAMES,
    _validate_topic_name,
    get_topics_dir,
    require_compiled_wikis,
    require_topic_dir,
)

# Named explicitly so log lines read the same under `python -m`.
logger = logging.getLogger("adversarial_wiki.server")

#: Protocol version returned by ``hello``; bumped on incompatible changes.
PROTOCOL_VERSION = 1
#: Longest request line accepted, in bytes (excluding the newline).
MAX_LINE_BYTES = 16 * 1024 * 1024
#: Largest source file ``sources.add`` accepts, in UTF-8 bytes.
MAX_SOURCE_BYTES = 8 * 1024 * 1024
#: Largest wiki page ``wiki.read`` returns, in bytes.
MAX_PAGE_BYTES = 4 * 1024 * 1024
#: Longest request id accepted when it is a string.
MAX_ID_LENGTH = 128
#: Longest debate question, in characters.
MAX_QUESTION_CHARS = 4000
#: Longest clarifying-round answer, in characters.
MAX_ANSWER_CHARS = 20000
#: Longest custom stance description, in characters.
MAX_STANCE_CHARS = 2000
#: Replaces the API key wherever it would otherwise be written.
REDACTED = "[redacted]"
#: Seconds :meth:`Server.serve` waits for running jobs after stdin closes.
SHUTDOWN_GRACE_SECONDS = 5.0

_SIDES = ("pro", "con")
_SOURCE_SUFFIXES = frozenset({".md", ".txt", ".url"})  # same as sources.SUPPORTED_SUFFIXES
# OpenRouter model ids: ``author/slug`` with an optional ``:variant``, and a
# leading ``~`` for the catalog's "latest" aliases.
_MODEL_RE = re.compile(r"[A-Za-z0-9~][A-Za-z0-9._:@/-]{0,127}")
# OpenRouter keys look like ``sk-or-v1-`` plus 64 hex digits. Keeping keys to
# these characters (and not too short) also keeps redaction from ever
# touching the JSON syntax of a protocol line.
_API_KEY_RE = re.compile(r"[A-Za-z0-9_-]{20,512}")
_MAX_FILENAME_LENGTH = 200
_MAX_PATH_LENGTH = 4096
_API_KEY_ENV_VAR = "OPENROUTER_API_KEY"  # same as llm.API_KEY_ENV_VAR

# ---------------------------------------------------------------------------
# Error codes (docs/sidecar-protocol.md lists each one)
# ---------------------------------------------------------------------------

PARSE_ERROR = "parse_error"
INVALID_REQUEST = "invalid_request"
METHOD_NOT_FOUND = "method_not_found"
INVALID_PARAMS = "invalid_params"
MISSING_API_KEY = "missing_api_key"
INVALID_API_KEY = "invalid_api_key"
RATE_LIMITED = "rate_limited"
NETWORK_ERROR = "network_error"
LLM_ERROR = "llm_error"
NO_SEARCH_RESULTS = "no_search_results"
NO_SOURCE_CONTENT = "no_source_content"
NO_SOURCES = "no_sources"
INVALID_TOPIC_NAME = "invalid_topic_name"
TOPIC_NOT_FOUND = "topic_not_found"
TOPIC_EXISTS = "topic_exists"
TOPIC_BUSY = "topic_busy"
WIKI_NOT_COMPILED = "wiki_not_compiled"
WIKI_SWAP_FAILED = "wiki_swap_failed"
SOURCE_EXISTS = "source_exists"
SOURCE_NOT_FOUND = "source_not_found"
PAGE_NOT_FOUND = "page_not_found"
DEBATE_NOT_FOUND = "debate_not_found"
DEBATE_STATE = "debate_state"
JOB_NOT_FOUND = "job_not_found"
SHUTTING_DOWN = "shutting_down"
CANCELLED = "cancelled"
IO_ERROR = "io_error"
WIKI_ERROR = "wiki_error"
INTERNAL = "internal"


class ProtocolError(Exception):
    """An error answered to the client as ``{code, message, data}``."""

    def __init__(self, code: str, message: str, data: dict | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.data = data or {}


def _invalid_params(message: str, param: str | None = None) -> ProtocolError:
    return ProtocolError(INVALID_PARAMS, message, {"param": param} if param else None)


# ---------------------------------------------------------------------------
# Secret redaction and output streams
# ---------------------------------------------------------------------------

class Redactor:
    """Remembers every API key this process was given and blanks it out.

    Keys are kept after they are replaced or cleared, so a key the user has
    since changed is still never written anywhere.
    """

    def __init__(self) -> None:
        self._secrets: set[str] = set()
        self._lock = threading.Lock()

    def add(self, secret: str) -> None:
        with self._lock:
            self._secrets.add(secret)

    def __call__(self, text: str) -> str:
        with self._lock:
            secrets = sorted(self._secrets, key=len, reverse=True)
        for secret in secrets:
            if secret in text:
                text = text.replace(secret, REDACTED)
        return text


class RedactingTextStream(io.TextIOBase):
    """Text stream that redacts secrets before writing to ``target``."""

    def __init__(self, target: TextIO, redact: Callable[[str], str]) -> None:
        super().__init__()
        self._target = target
        self._redact = redact
        self._lock = threading.Lock()

    def writable(self) -> bool:
        return True

    def write(self, s: str) -> int:
        with self._lock:
            self._target.write(self._redact(s))
        return len(s)

    def flush(self) -> None:
        with self._lock:
            self._target.flush()

    def fileno(self) -> int:
        return self._target.fileno()

    def isatty(self) -> bool:
        return False

    @property
    def encoding(self) -> str:  # type: ignore[override]
        return getattr(self._target, "encoding", "utf-8")


class MessageWriter:
    """Writes one JSON message per line to the protocol stream.

    Output is ASCII-only JSON (non-ASCII is escaped), so it is identical on
    every platform and code page. Writes from worker threads are serialised.
    A closed pipe (the app went away) is remembered and later writes are
    dropped.
    """

    def __init__(self, stream: BinaryIO, redact: Callable[[str], str]) -> None:
        self._stream = stream
        self._redact = redact
        self._lock = threading.Lock()
        self.closed = False

    def send(self, message: dict) -> None:
        line = json.dumps(message, ensure_ascii=True, separators=(",", ":"), allow_nan=False)
        data = self._redact(line).encode("ascii") + b"\n"
        with self._lock:
            if self.closed:
                return
            try:
                self._stream.write(data)
                self._stream.flush()
            except (BrokenPipeError, OSError, ValueError):
                self.closed = True
                logger.warning("protocol stream closed; dropping further output")


# ---------------------------------------------------------------------------
# Reporter that forwards library events as protocol events
# ---------------------------------------------------------------------------

class EventReporter:
    """``Reporter`` that sends each event as ``{id, event, data}``."""

    def __init__(self, writer: MessageWriter, request_id: int | str) -> None:
        self._writer = writer
        self._id = request_id

    def _emit(self, event: str, data: dict) -> None:
        self._writer.send({"id": self._id, "event": event, "data": data})

    def stage(self, name: str, message: str, *, side: str | None = None) -> None:
        self._emit("stage", {"name": name, "message": message, "side": side})

    def progress(self, name: str, current: int, total: int, *, side: str | None = None) -> None:
        self._emit("progress", {"name": name, "current": current, "total": total, "side": side})

    def warning(self, message: str, *, side: str | None = None) -> None:
        self._emit("warning", {"message": message, "side": side})

    def log(self, message: str) -> None:
        self._emit("log", {"message": message})


# ---------------------------------------------------------------------------
# Mapping exceptions to protocol errors
# ---------------------------------------------------------------------------

def _llm_error(exc: LLMError) -> ProtocolError:
    # LLMError messages are fixed sentences from llm.py, never upstream text.
    kind = getattr(exc, "kind", "error")
    status = getattr(exc, "status", None)
    if kind == "auth":
        return ProtocolError(
            INVALID_API_KEY,
            f"OpenRouter rejected the API key ({status or 401}). Check the key in Settings.",
            {"status": status or 401},
        )
    if kind == "rate_limit":
        data: dict[str, Any] = {"status": 429}
        retry_after = getattr(exc, "retry_after", None)
        if isinstance(retry_after, int):
            data["retry_after"] = retry_after
        return ProtocolError(
            RATE_LIMITED,
            "OpenRouter's rate limit was reached (429). Wait a minute, then try again.",
            data,
        )
    if kind == "network":
        return ProtocolError(
            NETWORK_ERROR,
            "Could not reach OpenRouter. Check the internet connection, then try again.",
            {"timeout": bool(getattr(exc, "timeout", False))},
        )
    if isinstance(status, int):
        return ProtocolError(LLM_ERROR, str(exc), {"status": status})
    return ProtocolError(LLM_ERROR, str(exc))


def error_from_exception(exc: BaseException) -> ProtocolError:
    """Return the protocol error for an exception raised by a handler."""
    if isinstance(exc, ProtocolError):
        return exc
    if isinstance(exc, Cancelled):
        return ProtocolError(CANCELLED, "Cancelled.")
    if isinstance(exc, MissingApiKey):
        return ProtocolError(
            MISSING_API_KEY, "No OpenRouter API key is configured. Add your key in Settings."
        )
    if isinstance(exc, LLMError):
        return _llm_error(exc)
    simple: list[tuple[type[WikiError], str]] = [
        (InvalidTopicName, INVALID_TOPIC_NAME),
        (TopicLocked, TOPIC_BUSY),
        (TopicNotFound, TOPIC_NOT_FOUND),
        (WikiNotCompiled, WIKI_NOT_COMPILED),
        (WikiSwapError, WIKI_SWAP_FAILED),
        (DebateNotFound, DEBATE_NOT_FOUND),
        (DebateStateError, DEBATE_STATE),
        (WikiError, WIKI_ERROR),
    ]
    for exc_type, code in simple:
        if isinstance(exc, exc_type):
            return ProtocolError(code, str(exc))
    if isinstance(exc, OSError):
        return ProtocolError(IO_ERROR, f"A file operation failed: {exc}")
    return ProtocolError(INTERNAL, "Internal error in the helper process; see its log for details.")


# ---------------------------------------------------------------------------
# Parameter validation
# ---------------------------------------------------------------------------

_Spec = dict[str, tuple[type | tuple[type, ...], bool]]


def _check_params(params: dict, spec: _Spec) -> dict:
    """Check ``params`` against ``{name: (types, required)}``.

    Unknown names, missing required names and wrong types are rejected with
    ``invalid_params``. ``None`` is accepted for an optional parameter
    whose types include ``type(None)``. Booleans never pass as integers.
    """
    unknown = sorted(set(params) - set(spec))
    if unknown:
        raise _invalid_params(f"Unknown parameter '{unknown[0][:64]}'.", unknown[0][:64])
    for name, (types, required) in spec.items():
        if name not in params:
            if required:
                raise _invalid_params(f"Missing required parameter '{name}'.", name)
            continue
        value = params[name]
        allowed = types if isinstance(types, tuple) else (types,)
        ok = isinstance(value, allowed) and not (isinstance(value, bool) and bool not in allowed)
        if not ok:
            names = " or ".join(_type_name(t) for t in allowed)
            raise _invalid_params(f"Parameter '{name}' must be {names}.", name)
    return params


def _type_name(t: type) -> str:
    return {str: "a string", bool: "a boolean", int: "an integer", type(None): "null",
            dict: "an object", list: "an array"}.get(t, t.__name__)


def _topic(params: dict) -> str:
    """Validate the ``topic`` parameter as a portable topic name."""
    value = params["topic"]
    if len(value) > 255:
        raise InvalidTopicName("topic must be at most 255 characters")
    return _validate_topic_name(value)


def _side(params: dict) -> str:
    side = params["side"]
    if side not in _SIDES:
        raise _invalid_params("Parameter 'side' must be 'pro' or 'con'.", "side")
    return side


def _bounded_text(params: dict, name: str, limit: int, *, required: bool) -> str | None:
    value = params.get(name)
    if value is None or not value.strip():
        if required:
            raise _invalid_params(f"Parameter '{name}' must not be empty.", name)
        return None
    if len(value) > limit:
        raise _invalid_params(f"Parameter '{name}' is longer than {limit} characters.", name)
    if "\0" in value:
        raise _invalid_params(f"Parameter '{name}' must not contain NUL characters.", name)
    return value.strip()


def _file_name_problem(name: str) -> str | None:
    """Why ``name`` is not one portable file name, or None when it is."""
    if not name or name != name.strip():
        return "must not be empty or start or end with whitespace"
    if len(name) > _MAX_FILENAME_LENGTH:
        return f"must be at most {_MAX_FILENAME_LENGTH} characters"
    if "/" in name or "\\" in name or name in {".", ".."}:
        return "must be a file name, not a path"
    if name.startswith("."):
        return "must not start with a dot"
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in name):
        return "must not contain control characters"
    if any(ch in _WINDOWS_FORBIDDEN_CHARS for ch in name):
        return f"must not contain any of {' '.join(_WINDOWS_FORBIDDEN_CHARS)}"
    if name.endswith((".", " ")):
        return "must not end with a dot or a space"
    if name.split(".", 1)[0].rstrip(" ").upper() in _WINDOWS_RESERVED_NAMES:
        return "uses a name reserved by Windows (CON, PRN, AUX, NUL, COM1-9, LPT1-9)"
    return None


def _source_filename(params: dict) -> str:
    """Validate a source file name: one portable component, supported type."""
    name = params["filename"]
    problem = _file_name_problem(name)
    if problem is None and Path(name).suffix.lower() not in _SOURCE_SUFFIXES:
        problem = "must end in .md, .txt or .url"
    if problem:
        raise _invalid_params(f"Source file name {problem}.", "filename")
    return name


def _page_name(params: dict) -> str:
    """Validate a wiki page name: one portable ``.md`` file name."""
    name = params["page"]
    problem = _file_name_problem(name)
    if problem is None and Path(name).suffix.lower() != ".md":
        problem = "must end in .md"
    if problem:
        raise _invalid_params(f"Page name {problem}.", "page")
    return name


def _check_url_list(content: str) -> None:
    """Require every non-comment line of a ``.url`` source to be http(s)."""
    for number, line in enumerate(content.splitlines(), start=1):
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if not re.match(r"https?://[^\s]+$", line, flags=re.IGNORECASE):
            raise _invalid_params(
                f"Line {number} of the .url source is not an http:// or https:// URL.", "content",
            )


# ---------------------------------------------------------------------------
# Topic and debate summaries
# ---------------------------------------------------------------------------

def _topic_mode(topic_dir: Path) -> str | None:
    if (topic_dir / "raw").is_dir():
        return "manual"
    if any((topic_dir / "wiki" / side / "sources.json").is_file() for side in _SIDES):
        return "auto"
    return None


def _compiled(topic_dir: Path) -> dict[str, bool]:
    return {side: (topic_dir / "wiki" / side / "index.md").is_file() for side in _SIDES}


def _utc_timestamp(seconds: float) -> str:
    return datetime.fromtimestamp(seconds, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _last_compiled(topic_dir: Path) -> str | None:
    """When the newest ``index.md`` was written (UTC), or None if neither side has one."""
    times = []
    for side in _SIDES:
        index = topic_dir / "wiki" / side / "index.md"
        try:
            if index.is_file():
                times.append(index.stat().st_mtime)
        except OSError:
            continue
    return _utc_timestamp(max(times)) if times else None


def _visible_files(directory: Path, suffixes: frozenset[str] | None = None) -> list[Path]:
    """Regular, non-hidden files in ``directory`` (symlinks skipped), by name."""
    if not directory.is_dir():
        return []
    found = []
    for entry in sorted(directory.iterdir(), key=lambda p: p.name):
        if entry.name.startswith(".") or entry.is_symlink() or not entry.is_file():
            continue
        if suffixes is not None and entry.suffix.lower() not in suffixes:
            continue
        found.append(entry)
    return found


def _debate_dirs(topic_dir: Path) -> list[Path]:
    debates = topic_dir / "debates"
    if not debates.is_dir():
        return []
    return [
        d for d in sorted(debates.iterdir(), key=lambda p: p.name)
        if d.is_dir() and not d.is_symlink() and (d / "output.md").is_file()
    ]


def _session_dict(session: Any) -> dict:
    """JSON view of a ``debate.DebateSession``."""
    return {
        "debate_id": session.debate_id,
        "topic": session.topic,
        "question": session.question,
        "status": session.status,
        "created": session.created,
        "updated": session.updated,
        "max_rounds": session.max_rounds,
        "rounds_remaining": session.rounds_remaining,
        "next_round": session.next_round,
        "pro_argument": session.pro_argument,
        "con_argument": session.con_argument,
        "assumptions": session.assumptions,
        "latest_questions": session.latest_questions,
        "rounds": [dict(r) for r in session.rounds],
        "pro_articles": [slug for slug, _ in session.pro_articles],
        "con_articles": [slug for slug, _ in session.con_articles],
    }


def _legacy_question(output_md: Path) -> str | None:
    """Read the question from an ``output.md`` written without ``state.json``."""
    try:
        text = output_md.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    match = re.match(r"# Question\s*\n\s*\n(.+?)\n", text)
    return match.group(1).strip() if match else None


# ---------------------------------------------------------------------------
# The server
# ---------------------------------------------------------------------------

_DEFERRED = object()  # a job handler's return value: the response comes later


@dataclass
class _Job:
    request_id: int | str
    method: str
    topic: str
    topic_key: str
    token: CancelToken = field(default_factory=CancelToken)
    thread: threading.Thread | None = None


def _id_key(request_id: int | str) -> str:
    return json.dumps(request_id)


class Server:
    """Protocol state machine; :meth:`serve` drives it from a byte stream.

    Args:
        writer: Where responses and events go.
        redactor: Told about the API key ``configure`` receives.
        fake: Whether fake mode (``--fake``) replaced the model and web
            access; reported by ``hello``.
    """

    def __init__(self, writer: MessageWriter, redactor: Redactor, *, fake: bool = False) -> None:
        self._writer = writer
        self._redactor = redactor
        self._fake = fake
        self._lock = threading.Lock()
        self._jobs_by_topic: dict[str, _Job] = {}
        self._jobs_by_id: dict[str, _Job] = {}
        self._closing = False
        self._api_key: str | None = None
        self._model: str | None = None
        self._topics_dir: str | None = None
        self._methods: dict[str, Callable[[int | str, dict], Any]] = {
            "hello": self._hello,
            "configure": self._configure,
            "key.check": self._key_check,
            "topics.list": self._topics_list,
            "topics.get": self._topics_get,
            "topics.create": self._topics_create,
            "wiki.read": self._wiki_read,
            "sources.add": self._sources_add,
            "sources.remove": self._sources_remove,
            "compile.start": self._compile_start,
            "debate.start": self._debate_start,
            "debate.answer": self._debate_answer,
            "debate.list": self._debate_list,
            "debate.get": self._debate_get,
            "lint.run": self._lint_run,
            "job.cancel": self._job_cancel,
        }

    @property
    def methods(self) -> list[str]:
        """Names of every method this server implements."""
        return sorted(self._methods)

    # -- transport ---------------------------------------------------------

    def serve(self, stream: BinaryIO, *, max_line_bytes: int = MAX_LINE_BYTES) -> int:
        """Answer requests from ``stream`` until it closes; return an exit code.

        When the stream closes, running jobs are cancelled and given
        :data:`SHUTDOWN_GRACE_SECONDS` to stop.
        """
        try:
            for line in _read_lines(stream, max_line_bytes):
                if line is None:
                    self._send_error(None, ProtocolError(
                        INVALID_REQUEST,
                        f"Request line is longer than {max_line_bytes} bytes and was discarded.",
                    ))
                    continue
                self.handle_line(line)
                if self._writer.closed:
                    break
        finally:
            self.shutdown()
        return 0

    def handle_line(self, raw: bytes) -> None:
        """Parse and answer one request line. Never raises."""
        request_id: int | str | None = None
        try:
            if not raw.strip():
                return
            try:
                text = raw.decode("utf-8")
                message = json.loads(text, parse_constant=_reject_constant)
            except (UnicodeDecodeError, ValueError, RecursionError) as exc:
                raise ProtocolError(PARSE_ERROR, f"Request is not valid UTF-8 JSON: {_short(exc)}") from None
            if not isinstance(message, dict):
                raise ProtocolError(INVALID_REQUEST, "Request must be a JSON object.")
            request_id = _request_id(message)
            unknown = sorted(set(message) - {"id", "method", "params"})
            if unknown:
                raise ProtocolError(
                    INVALID_REQUEST, f"Unknown request member '{unknown[0][:64]}'.",
                )
            method = message.get("method")
            if not isinstance(method, str) or not method:
                raise ProtocolError(INVALID_REQUEST, "Request 'method' must be a non-empty string.")
            params = message.get("params", {})
            if not isinstance(params, dict):
                raise _invalid_params("Request 'params' must be a JSON object.")
            handler = self._methods.get(method)
            if handler is None:
                raise ProtocolError(
                    METHOD_NOT_FOUND, f"Unknown method '{method[:100]}'.", {"method": method[:100]},
                )
            result = handler(request_id, params)
            if result is not _DEFERRED:
                self._writer.send({"id": request_id, "result": result})
        except Exception as exc:  # every failure becomes a structured error
            self._send_error(request_id, exc)

    def _send_error(self, request_id: int | str | None, exc: BaseException) -> None:
        error = error_from_exception(exc)
        if error.code == INTERNAL:
            logger.error("internal error answering request %r", request_id, exc_info=exc)
        else:
            logger.info("request %r failed: %s (%s)", request_id, error.code, error.message)
        self._writer.send({
            "id": request_id,
            "error": {"code": error.code, "message": error.message, "data": error.data},
        })

    def shutdown(self, timeout: float = SHUTDOWN_GRACE_SECONDS) -> None:
        """Cancel running jobs and wait up to ``timeout`` seconds for them."""
        with self._lock:
            self._closing = True
            jobs = list(self._jobs_by_id.values())
        for job in jobs:
            job.token.cancel()
        deadline = time.monotonic() + timeout
        for job in jobs:
            if job.thread is not None:
                job.thread.join(max(deadline - time.monotonic(), 0))
                if job.thread.is_alive():
                    logger.warning("job %r did not stop within %.0fs", job.request_id, timeout)

    # -- jobs --------------------------------------------------------------

    def _start_job(
        self,
        request_id: int | str,
        method: str,
        topic: str,
        work: Callable[[EventReporter, CancelToken], dict],
    ) -> object:
        job = _Job(request_id=request_id, method=method, topic=topic, topic_key=topic.casefold())
        with self._lock:
            if self._closing:
                raise ProtocolError(SHUTTING_DOWN, "The helper is shutting down.")
            if _id_key(request_id) in self._jobs_by_id:
                raise ProtocolError(
                    INVALID_REQUEST, "A running job already uses this request id.",
                )
            running = self._jobs_by_topic.get(job.topic_key)
            if running is not None:
                raise ProtocolError(
                    TOPIC_BUSY,
                    f"Topic '{topic}' already has a job running ({running.method}). "
                    "Wait for it to finish or cancel it, then try again.",
                    {"topic": running.topic, "job": running.request_id, "method": running.method},
                )
            self._jobs_by_topic[job.topic_key] = job
            self._jobs_by_id[_id_key(request_id)] = job
            job.thread = threading.Thread(
                target=self._run_job, args=(job, work), name=f"job-{method}", daemon=True,
            )
            job.thread.start()
        logger.info("job %r started: %s on topic %r", request_id, method, topic)
        return _DEFERRED

    def _run_job(self, job: _Job, work: Callable[[EventReporter, CancelToken], dict]) -> None:
        reporter = EventReporter(self._writer, job.request_id)
        result: dict | None = None
        failure: BaseException | None = None
        try:
            result = work(reporter, job.token)
        except Exception as exc:
            failure = exc
        finally:
            # Free the topic before answering, so a client that starts the
            # next job as soon as it sees the response is not refused.
            with self._lock:
                self._jobs_by_topic.pop(job.topic_key, None)
                self._jobs_by_id.pop(_id_key(job.request_id), None)
        if failure is None:
            try:
                self._writer.send({"id": job.request_id, "result": result})
                logger.info("job %r finished", job.request_id)
                return
            except Exception as exc:  # result not serialisable: a bug, report it
                failure = exc
        self._send_error(job.request_id, failure)

    def _topic_busy(self, topic: str) -> _Job | None:
        with self._lock:
            return self._jobs_by_topic.get(topic.casefold())

    def _require_idle(self, topic: str) -> None:
        running = self._topic_busy(topic)
        if running is not None:
            raise ProtocolError(
                TOPIC_BUSY,
                f"Topic '{topic}' has a job running ({running.method}); "
                "wait for it to finish or cancel it first.",
                {"topic": running.topic, "job": running.request_id, "method": running.method},
            )

    # -- methods: session --------------------------------------------------

    def _hello(self, request_id: int | str, params: dict) -> dict:
        _check_params(params, {})
        return {"protocol": PROTOCOL_VERSION, "version": package_version(), "fake": self._fake}

    def _configure(self, request_id: int | str, params: dict) -> dict:
        _check_params(params, {
            "api_key": ((str, type(None)), False),
            "model": ((str, type(None)), False),
            "topics_dir": ((str, type(None)), False),
        })
        from adversarial_wiki import llm

        # Validate everything before changing anything.
        new_key = self._api_key
        if "api_key" in params:
            key = (params["api_key"] or "").strip()
            if key and not _API_KEY_RE.fullmatch(key):
                # The message never includes the value.
                raise _invalid_params(
                    "Parameter 'api_key' must be 20 to 512 letters, digits, '-' or '_'.", "api_key",
                )
            if key and llm.is_anthropic_key(key):
                self._redactor.add(key)
                raise _invalid_params(
                    "Parameter 'api_key' is an Anthropic key; Anthropic keys no longer work. "
                    "Use an OpenRouter key.", "api_key",
                )
            new_key = key or None
        new_model = self._model
        if "model" in params:
            model = (params["model"] or "").strip()
            if model and not _MODEL_RE.fullmatch(model):
                raise _invalid_params(
                    "Parameter 'model' must be an OpenRouter model id such as "
                    "'anthropic/claude-opus-4.6'.", "model",
                )
            new_model = model or None
        new_topics_dir = self._topics_dir
        if "topics_dir" in params:
            topics_dir = (params["topics_dir"] or "").strip()
            if topics_dir:
                if len(topics_dir) > _MAX_PATH_LENGTH or "\0" in topics_dir:
                    raise _invalid_params("Parameter 'topics_dir' is not a valid path.", "topics_dir")
                if not Path(topics_dir).expanduser().is_absolute():
                    raise _invalid_params("Parameter 'topics_dir' must be an absolute path.", "topics_dir")
            new_topics_dir = topics_dir or None

        if new_key:
            self._redactor.add(new_key)
        self._api_key, self._model, self._topics_dir = new_key, new_model, new_topics_dir
        llm.configure(api_key=new_key, model=new_model)
        logger.info("configured (api key set=%s, model=%s)", new_key is not None, llm.get_model())
        return {
            "api_key_configured": new_key is not None,
            "model": llm.get_model(),
            "topics_dir": str(get_topics_dir(self._topics_dir)),
        }

    def _key_check(self, request_id: int | str, params: dict) -> object:
        _check_params(params, {})
        from adversarial_wiki import llm

        with self._lock:
            if self._closing:
                raise ProtocolError(SHUTTING_DOWN, "The helper is shutting down.")
        if self._api_key is None:
            # Answered at once: there is nothing to send to OpenRouter.
            raise error_from_exception(MissingApiKey("no key configured"))

        def run() -> None:
            # Off the reader thread, so other requests are answered meanwhile.
            try:
                llm.check_key()
            except Exception as exc:
                self._send_error(request_id, exc)
                return
            self._writer.send({"id": request_id, "result": {"valid": True, "model": llm.get_model()}})

        threading.Thread(target=run, name="key-check", daemon=True).start()
        return _DEFERRED

    # -- methods: topics and sources ----------------------------------------

    def _topic_summary(self, name: str, topic_dir: Path) -> dict:
        running = self._topic_busy(name)
        return {
            "name": name,
            "mode": _topic_mode(topic_dir),
            "compiled": _compiled(topic_dir),
            "last_compiled": _last_compiled(topic_dir),
            "debates": len(_debate_dirs(topic_dir)),
            "busy": running is not None,
        }

    def _topics_list(self, request_id: int | str, params: dict) -> dict:
        _check_params(params, {})
        root = get_topics_dir(self._topics_dir)
        topics = []
        if root.is_dir():
            for entry in sorted(root.iterdir(), key=lambda p: (p.name.casefold(), p.name)):
                if entry.name.startswith(".") or entry.is_symlink() or not entry.is_dir():
                    continue
                try:
                    name = _validate_topic_name(entry.name)
                except InvalidTopicName:
                    continue
                if name != entry.name:
                    continue
                topics.append(self._topic_summary(name, entry))
        return {"topics_dir": str(root), "topics": topics}

    def _topics_get(self, request_id: int | str, params: dict) -> dict:
        _check_params(params, {"topic": (str, True)})
        topic = _topic(params)
        topic_dir = require_topic_dir(topic, self._topics_dir)
        summary = self._topic_summary(topic, topic_dir)
        sides = {}
        for side in _SIDES:
            wiki_dir = topic_dir / "wiki" / side
            sides[side] = {
                "compiled": summary["compiled"][side],
                "pages": [p.name for p in _visible_files(wiki_dir, frozenset({".md"}))],
                "has_sources_json": (wiki_dir / "sources.json").is_file(),
                "sources": [
                    {"filename": p.name, "size": p.stat().st_size}
                    for p in _visible_files(topic_dir / "raw" / side, _SOURCE_SUFFIXES)
                ],
            }
        return {**summary, "path": str(topic_dir), "sides": sides}

    def _topics_create(self, request_id: int | str, params: dict) -> dict:
        _check_params(params, {"topic": (str, True), "mode": (str, True)})
        topic = _topic(params)
        mode = params["mode"]
        if mode not in ("manual", "auto"):
            raise _invalid_params("Parameter 'mode' must be 'manual' or 'auto'.", "mode")
        root = get_topics_dir(self._topics_dir)
        if root.is_dir():
            # Windows and macOS folders are case-insensitive; refuse a name
            # that differs from an existing topic only in case everywhere.
            for entry in root.iterdir():
                if entry.name.casefold() == topic.casefold():
                    raise ProtocolError(
                        TOPIC_EXISTS, f"Topic '{entry.name}' already exists.", {"topic": entry.name},
                    )
        from adversarial_wiki.utils import init_topic_dirs

        topic_dir = init_topic_dirs(topic, mode, self._topics_dir)
        return self._topic_summary(topic, topic_dir)

    def _wiki_read(self, request_id: int | str, params: dict) -> dict:
        _check_params(params, {"topic": (str, True), "side": (str, True), "page": (str, True)})
        topic, side, page = _topic(params), _side(params), _page_name(params)
        topic_dir = require_topic_dir(topic, self._topics_dir)
        target = topic_dir / "wiki" / side / page
        missing = ProtocolError(
            PAGE_NOT_FOUND, f"No page named '{page}' in the {side} wiki.", {"page": page, "side": side},
        )
        # Only regular files directly in wiki/<side>/; a symlink could point anywhere.
        if target.is_symlink() or not target.is_file() or target.parent.is_symlink():
            raise missing
        root = get_topics_dir(self._topics_dir).resolve()
        if not target.resolve().is_relative_to(root):
            raise missing
        stat = target.stat()
        if stat.st_size > MAX_PAGE_BYTES:
            raise ProtocolError(
                IO_ERROR, f"'{page}' is larger than {MAX_PAGE_BYTES // (1024 * 1024)} MiB and was not read.",
            )
        content = target.read_text(encoding="utf-8", errors="replace")
        return {
            "topic": topic, "side": side, "page": page, "content": content,
            "modified": _utc_timestamp(stat.st_mtime),
        }

    def _sources_add(self, request_id: int | str, params: dict) -> dict:
        _check_params(params, {
            "topic": (str, True), "side": (str, True), "filename": (str, True),
            "content": (str, True), "replace": (bool, False),
        })
        topic, side, filename = _topic(params), _side(params), _source_filename(params)
        content = params["content"]
        size = len(content.encode("utf-8", errors="surrogatepass"))
        if size > MAX_SOURCE_BYTES:
            raise _invalid_params(
                f"Source is larger than {MAX_SOURCE_BYTES // (1024 * 1024)} MiB.", "content",
            )
        if "\0" in content:
            raise _invalid_params("Source content must be text (it contains NUL characters).", "content")
        try:
            content.encode("utf-8")
        except UnicodeEncodeError:
            raise _invalid_params("Source content is not valid Unicode text.", "content") from None
        if filename.lower().endswith(".url"):
            _check_url_list(content)
        topic_dir = require_topic_dir(topic, self._topics_dir)
        self._require_idle(topic)
        raw_dir = topic_dir / "raw" / side
        # Adding a file makes this a manual topic, as `compile --manual` would.
        for s in _SIDES:
            (topic_dir / "raw" / s).mkdir(parents=True, exist_ok=True)
        target = raw_dir / filename
        if target.is_symlink() or (target.exists() and not target.is_file()):
            raise ProtocolError(SOURCE_EXISTS, f"'{filename}' exists and is not a regular file.")
        if target.exists() and not params.get("replace", False):
            raise ProtocolError(
                SOURCE_EXISTS, f"A source named '{filename}' already exists on the {side} side.",
                {"filename": filename, "side": side},
            )
        from adversarial_wiki.fsops import atomic_write_text

        atomic_write_text(target, content)
        return {"topic": topic, "side": side, "filename": filename, "size": size}

    def _sources_remove(self, request_id: int | str, params: dict) -> dict:
        _check_params(params, {"topic": (str, True), "side": (str, True), "filename": (str, True)})
        topic, side, filename = _topic(params), _side(params), _source_filename(params)
        topic_dir = require_topic_dir(topic, self._topics_dir)
        self._require_idle(topic)
        target = topic_dir / "raw" / side / filename
        if target.is_symlink() or not target.is_file():
            raise ProtocolError(
                SOURCE_NOT_FOUND, f"No source named '{filename}' on the {side} side.",
                {"filename": filename, "side": side},
            )
        target.unlink()
        return {"topic": topic, "side": side, "filename": filename, "removed": True}

    # -- methods: jobs -------------------------------------------------------

    def _compile_start(self, request_id: int | str, params: dict) -> object:
        _check_params(params, {
            "topic": (str, True), "mode": (str, True),
            "pro_stance": ((str, type(None)), False), "con_stance": ((str, type(None)), False),
        })
        topic = _topic(params)
        mode = params["mode"]
        if mode not in ("manual", "auto"):
            raise _invalid_params("Parameter 'mode' must be 'manual' or 'auto'.", "mode")
        pro_stance = _bounded_text(params, "pro_stance", MAX_STANCE_CHARS, required=False)
        con_stance = _bounded_text(params, "con_stance", MAX_STANCE_CHARS, required=False)
        if mode == "manual" and (pro_stance or con_stance):
            raise _invalid_params("Stances apply to auto mode only.", "pro_stance" if pro_stance else "con_stance")
        topics_dir = self._topics_dir

        def work(reporter: EventReporter, cancel: CancelToken) -> dict:
            from adversarial_wiki.locking import topic_lock
            from adversarial_wiki.utils import init_topic_dirs

            topic_dir = init_topic_dirs(topic, mode, topics_dir)
            with topic_lock(topic_dir, reporter=reporter):
                if mode == "manual":
                    sides = _compile_manual(topic, topic_dir, reporter, cancel)
                else:
                    sides = _compile_auto(topic, pro_stance, con_stance, topic_dir, reporter, cancel)
            return {"topic": topic, "mode": mode, "sides": sides, "compiled": _compiled(topic_dir)}

        return self._start_job(request_id, "compile.start", topic, work)

    def _debate_start(self, request_id: int | str, params: dict) -> object:
        _check_params(params, {"topic": (str, True), "question": (str, True)})
        topic = _topic(params)
        question = _bounded_text(params, "question", MAX_QUESTION_CHARS, required=True)
        assert question is not None
        topic_dir = require_topic_dir(topic, self._topics_dir)
        require_compiled_wikis(topic, topic_dir)

        def work(reporter: EventReporter, cancel: CancelToken) -> dict:
            from adversarial_wiki.debate import start_debate

            session = start_debate(topic, question, topic_dir, reporter=reporter, cancel=cancel)
            return {"debate": _session_dict(session)}

        return self._start_job(request_id, "debate.start", topic, work)

    def _debate_answer(self, request_id: int | str, params: dict) -> object:
        _check_params(params, {"topic": (str, True), "debate_id": (str, True), "answer": (str, True)})
        topic = _topic(params)
        answer = _bounded_text(params, "answer", MAX_ANSWER_CHARS, required=True)
        assert answer is not None
        debate_id = params["debate_id"]
        topic_dir = require_topic_dir(topic, self._topics_dir)
        from adversarial_wiki.debate import load_debate

        session = load_debate(topic, debate_id, topic_dir)  # fail fast on a bad id
        if not session.rounds_remaining:
            raise DebateStateError(
                f"Debate '{debate_id}' has reached the limit of {session.max_rounds} clarifying rounds."
            )

        def work(reporter: EventReporter, cancel: CancelToken) -> dict:
            from adversarial_wiki.debate import answer_round

            updated = answer_round(topic, debate_id, answer, topic_dir, reporter=reporter, cancel=cancel)
            return {"debate": _session_dict(updated)}

        return self._start_job(request_id, "debate.answer", topic, work)

    def _job_cancel(self, request_id: int | str, params: dict) -> dict:
        _check_params(params, {"job": ((int, str), True)})
        job_id = params["job"]
        with self._lock:
            job = self._jobs_by_id.get(_id_key(job_id))
        if job is None:
            raise ProtocolError(JOB_NOT_FOUND, "No running job has that id.", {"job": job_id})
        job.token.cancel()
        logger.info("job %r cancel requested", job_id)
        return {"job": job_id, "cancelling": True}

    # -- methods: debates and lint (quick, answered inline) -----------------

    def _debate_list(self, request_id: int | str, params: dict) -> dict:
        _check_params(params, {"topic": (str, True)})
        topic = _topic(params)
        topic_dir = require_topic_dir(topic, self._topics_dir)
        from adversarial_wiki.debate import STATE_FILENAME, load_debate

        debates = []
        for debate_dir in _debate_dirs(topic_dir):
            entry: dict[str, Any] = {"debate_id": debate_dir.name}
            if (debate_dir / STATE_FILENAME).is_file():
                try:
                    session = load_debate(topic, debate_dir.name, topic_dir)
                except (DebateStateError, DebateNotFound):
                    session = None
            else:
                session = None
            if session is not None:
                entry.update({
                    "question": session.question, "status": session.status,
                    "rounds": len(session.rounds), "rounds_remaining": session.rounds_remaining,
                    "created": session.created, "updated": session.updated, "resumable": True,
                })
            else:
                entry.update({
                    "question": _legacy_question(debate_dir / "output.md"), "status": None,
                    "rounds": None, "rounds_remaining": 0, "created": None, "updated": None,
                    "resumable": False,
                })
            debates.append(entry)
        return {"topic": topic, "debates": debates}

    def _debate_get(self, request_id: int | str, params: dict) -> dict:
        _check_params(params, {"topic": (str, True), "debate_id": (str, True)})
        topic = _topic(params)
        topic_dir = require_topic_dir(topic, self._topics_dir)
        from adversarial_wiki.debate import STATE_FILENAME, _debate_dir, load_debate

        debate_dir = _debate_dir(topic, topic_dir, params["debate_id"])
        session = None
        if (debate_dir / STATE_FILENAME).is_file():
            session = _session_dict(load_debate(topic, debate_dir.name, topic_dir))
        output = (debate_dir / "output.md").read_text(encoding="utf-8", errors="replace")
        return {
            "topic": topic, "debate_id": debate_dir.name, "resumable": session is not None,
            "debate": session, "output": output,
        }

    def _lint_run(self, request_id: int | str, params: dict) -> dict:
        _check_params(params, {"topic": (str, True)})
        topic = _topic(params)
        topic_dir = require_topic_dir(topic, self._topics_dir)
        from adversarial_wiki.lint import lint_topic_details

        results = lint_topic_details(topic_dir)
        return {
            "topic": topic,
            "passed": not any(results.values()),
            "sides": {
                side: {
                    "passed": not issues,
                    "issues": [issue.message for issue in issues],
                    "details": [{"message": issue.message, "page": issue.page} for issue in issues],
                }
                for side, issues in results.items()
            },
        }


# ---------------------------------------------------------------------------
# Compile bodies (run on a job thread while the topic lock is held)
# ---------------------------------------------------------------------------

def _compile_manual(topic: str, topic_dir: Path, reporter: EventReporter, cancel: CancelToken) -> dict:
    from adversarial_wiki.compiler import compile_wiki
    from adversarial_wiki.sources import read_sources_from_dir

    raw = {side: topic_dir / "raw" / side for side in _SIDES}
    sources = {side: read_sources_from_dir(raw[side], reporter=reporter, cancel=cancel) for side in _SIDES}
    if not any(sources.values()):
        raise ProtocolError(
            NO_SOURCES, "No source files found. Add .md, .txt or .url files to the Pro or Con side.",
            {"sides": {side: "no_sources" for side in _SIDES}},
        )
    sides: dict[str, str] = {}
    for side in _SIDES:
        if sources[side]:
            reporter.stage("compile", f"Compiling wiki from {len(sources[side])} source(s)...", side=side)
            compile_wiki(topic, side, sources[side], topic_dir, reporter=reporter, cancel=cancel)
            # As in auto mode: the side's new wiki has replaced the old one.
            reporter.stage("done", "Done.", side=side)
            sides[side] = "compiled"
        else:
            reporter.warning("no source files found; skipping this side.", side=side)
            sides[side] = "no_sources"
    return sides


def _compile_auto(
    topic: str,
    pro_stance: str | None,
    con_stance: str | None,
    topic_dir: Path,
    reporter: EventReporter,
    cancel: CancelToken,
) -> dict:
    from adversarial_wiki.research import SIDE_COMPILED, SIDE_NO_SEARCH_RESULTS, run_research

    sides = run_research(topic, pro_stance, con_stance, topic_dir, reporter=reporter, cancel=cancel)
    if SIDE_COMPILED not in sides.values():
        if SIDE_NO_SEARCH_RESULTS in sides.values():
            raise ProtocolError(
                NO_SEARCH_RESULTS,
                "The web search returned no results, so no wiki was compiled. "
                "Search is rate limited at times; wait a few minutes or reword the stances.",
                {"sides": sides},
            )
        raise ProtocolError(
            NO_SOURCE_CONTENT,
            "None of the search results could be fetched, so no wiki was compiled.",
            {"sides": sides},
        )
    return sides


# ---------------------------------------------------------------------------
# Transport helpers
# ---------------------------------------------------------------------------

def _reject_constant(name: str) -> Any:
    raise ValueError(f"{name} is not valid JSON")


def _short(exc: BaseException) -> str:
    return str(exc)[:200]


def _request_id(message: dict) -> int | str:
    if "id" not in message:
        raise ProtocolError(INVALID_REQUEST, "Request needs an 'id' (string or integer).")
    request_id = message["id"]
    if isinstance(request_id, bool) or not isinstance(request_id, (int, str)):
        raise ProtocolError(INVALID_REQUEST, "Request 'id' must be a string or an integer.")
    if isinstance(request_id, str) and not 1 <= len(request_id) <= MAX_ID_LENGTH:
        raise ProtocolError(INVALID_REQUEST, f"Request 'id' must be 1 to {MAX_ID_LENGTH} characters.")
    if isinstance(request_id, int) and not -(2**53) < request_id < 2**53:
        raise ProtocolError(INVALID_REQUEST, "Request 'id' must be a safe integer.")
    return request_id


def _read_lines(stream: BinaryIO, max_bytes: int) -> Iterator[bytes | None]:
    """Yield request lines from ``stream``; ``None`` for each over-long line.

    An over-long line is read to its end and discarded without being held
    in memory. A final line without a newline is still yielded.
    """
    while True:
        line = stream.readline(max_bytes + 1)
        if not line:
            return
        if len(line) > max_bytes and not line.endswith(b"\n"):
            while True:
                rest = stream.readline(64 * 1024)
                if not rest or rest.endswith(b"\n"):
                    break
            yield None
            continue
        yield line


def package_version() -> str:
    """Return the installed ``adversarial-wiki`` version."""
    from importlib import metadata

    try:
        return metadata.version("adversarial-wiki")
    except metadata.PackageNotFoundError:  # pragma: no cover - source checkout without install
        return "0+unknown"


def _claim_stdout() -> BinaryIO:
    """Reserve the real stdout for protocol messages and divert everything else.

    Returns a binary stream on a duplicate of file descriptor 1. Descriptor
    1 itself, and ``sys.stdout``, then point at stderr.
    """
    sys.stdout.flush()
    protocol_fd = os.dup(1)
    os.dup2(2, 1)
    if sys.platform == "win32":  # pragma: no cover - exercised on Windows CI
        import msvcrt

        msvcrt.setmode(protocol_fd, os.O_BINARY)
        msvcrt.setmode(0, os.O_BINARY)
    return open(protocol_fd, "wb", buffering=0)  # noqa: SIM115 - lives for the process


def _setup_logging(stream: TextIO | io.TextIOBase, verbosity: int) -> None:
    level = logging.WARNING if verbosity <= 0 else (logging.INFO if verbosity == 1 else logging.DEBUG)
    handler = logging.StreamHandler(stream)
    handler.setFormatter(logging.Formatter(
        "%(levelname).1s %(asctime)s %(name)s: %(message)s", datefmt="%H:%M:%S",
    ))
    root = logging.getLogger()
    for existing in list(root.handlers):
        root.removeHandler(existing)
    root.addHandler(handler)
    root.setLevel(level)


def run(verbosity: int = 0, *, fake: bool = False, fake_delay: float = 0.0) -> int:
    """Run the helper on this process's stdin and stdout; return an exit code.

    Args:
        verbosity: 0 logs warnings, 1 adds info, 2 or more adds debug. Logs
            always go to stderr.
        fake: Replace the OpenRouter client, web search and page fetch with
            the offline fakes in :mod:`adversarial_wiki.fakes`. For smoke
            tests of the packaged app only; off by default.
        fake_delay: Seconds each fake model call takes (fake mode only).
    """
    redactor = Redactor()
    protocol_out = _claim_stdout()
    stderr = RedactingTextStream(sys.__stderr__ or sys.stderr, redactor)
    sys.stderr = stderr  # type: ignore[assignment]
    sys.stdout = stderr  # type: ignore[assignment]
    _setup_logging(stderr, verbosity)
    # The desktop app supplies the key through `configure`; a key in the
    # environment (or a .env file the CLI loaded) is not used.
    os.environ.pop(_API_KEY_ENV_VAR, None)
    if fake:
        from adversarial_wiki import fakes

        fakes.install(delay=fake_delay)

    server = Server(MessageWriter(protocol_out, redactor), redactor, fake=fake)
    logger.info("helper started (protocol %d, version %s, pid %d)",
                PROTOCOL_VERSION, package_version(), os.getpid())
    stdin = sys.stdin.buffer if sys.stdin is not None else open(0, "rb", closefd=False)  # noqa: SIM115
    code = server.serve(stdin)
    logger.info("stdin closed; helper exiting")
    return code


def main(argv: list[str] | None = None) -> int:
    """Entry point for ``python -m adversarial_wiki.server``."""
    parser = argparse.ArgumentParser(
        prog="python -m adversarial_wiki.server",
        description=(
            "Desktop helper process: serves the adversarial-wiki core as newline-delimited "
            "JSON on stdin/stdout. See docs/sidecar-protocol.md."
        ),
    )
    parser.add_argument("--stdio", action="store_true",
                        help="Serve on stdin/stdout (the default and only transport).")
    parser.add_argument("-v", "--verbose", action="count", default=0,
                        help="Log more to stderr (-v info, -vv debug).")
    parser.add_argument("--fake", action="store_true",
                        help="Simulate the model, web search and page fetches (smoke tests only).")
    parser.add_argument("--fake-delay", type=float, default=0.0, metavar="SECONDS",
                        help="With --fake: seconds each simulated model call takes.")
    args = parser.parse_args(argv)
    if args.fake_delay and not args.fake:
        parser.error("--fake-delay requires --fake")
    if not 0.0 <= args.fake_delay <= 60.0:
        parser.error("--fake-delay must be between 0 and 60 seconds")
    return run(verbosity=args.verbose, fake=args.fake, fake_delay=args.fake_delay)


if __name__ == "__main__":  # pragma: no cover - exercised through subprocess tests
    sys.exit(main())
