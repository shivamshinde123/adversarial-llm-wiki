# Helper-process protocol (desktop sidecar)

Protocol version: **1**

The desktop app runs the Python core as a helper process and talks to it over
newline-delimited JSON (NDJSON) on the helper's stdin and stdout. The Electron
main process is the only client. It spawns the helper, writes requests to its
stdin and reads responses and events from its stdout. The helper opens no
network port and needs no auth token, so it never triggers a firewall prompt.

The implementation is `src/adversarial_wiki/server.py`. The contract tests in
`tests/test_server.py` start it as a subprocess and drive it over its pipes.
Those tests also check that this document lists exactly the methods and error
codes the server implements.

## Starting the helper

```
python -I -m adversarial_wiki.server [-v | -vv]
adversarial-wiki serve --stdio
```

- Both commands start the same server. `--stdio` is accepted by both and is
  the only transport. `adversarial-wiki serve` without `--stdio` is a usage
  error (exit code 2).
- `-v` logs at info level and `-vv` at debug level. Logs always go to stderr.
- `--fake` (module form only) starts the helper in **fake mode**: the
  OpenRouter connection, DuckDuckGo search and page fetches are replaced by the
  offline fakes in `src/adversarial_wiki/fakes.py`, so compile, debate and
  lint run end to end with no network and no cost. Any well-formed key passed
  to `configure` is accepted and never sent anywhere. `--fake-delay SECONDS`
  (0 to 60, only with `--fake`) makes each simulated model call take that
  long, so cancellation can be tested. Fake mode is off by default; the
  desktop app turns it on only for its CI-gated helper smoke test.
- With the CLI form, put `-v` before `serve`: `adversarial-wiki -v serve --stdio`.
- The helper exits with code 0 when stdin closes. Jobs still running are
  cancelled and get up to 5 seconds to stop at a checkpoint.

## Framing

- Every message is one JSON object on one line, terminated by `\n`.
- Requests must be UTF-8. Blank lines are ignored. A final line without a
  newline is still read when stdin closes.
- Responses and events are ASCII-only JSON: non-ASCII characters are escaped
  as `\uXXXX`, so the bytes are the same on every platform and code page.
- A request line may be at most 16 MiB, not counting the newline. A longer line
  is read to its end, discarded, and answered with an `invalid_request` error
  whose `id` is `null`. The server keeps running.
- `NaN`, `Infinity` and `-Infinity` are rejected as invalid JSON.

## Message shapes

| Kind | Shape | Direction |
|---|---|---|
| Request | `{"id": <id>, "method": "<name>", "params": {...}}` | app → helper |
| Success response | `{"id": <id>, "result": {...}}` | helper → app |
| Error response | `{"id": <id>, "error": {"code": "<code>", "message": "<text>", "data": {...}}}` | helper → app |
| Event | `{"id": <id>, "event": "<name>", "data": {...}}` | helper → app |

- **Request `id`:** required. It is a string of 1 to 128 characters or an
  integer (booleans and floats are rejected). The response echoes it exactly.
  When a request is too malformed for its id to be read, the error response
  has `"id": null`.
- **Request members:** only `id`, `method` and `params` are allowed. `params`
  is optional and defaults to `{}`; when present it must be an object.
- **Parameters:** every method rejects unknown parameter names, missing
  required parameters and wrong types with `invalid_params`. `data.param`
  names the offending parameter when there is one.
- **Errors:** `message` is plain text a user can read. `data` is always an
  object, empty when there is nothing to add. Neither ever contains the API key.
- **Exactly one response:** every request with a readable id gets one. A job
  request (below) may get events first.

## Jobs, events and cancellation

`compile.start`, `debate.start` and `debate.answer` are **jobs**. Their
parameters are checked straight away; a bad request gets its error response at
once and no job starts. Otherwise the job runs on a worker thread:

- The job is identified by its request `id`.
- While it runs, the helper sends events whose `id` is that request id.
- When it ends, the helper sends the request's single response: the result,
  or an error such as `cancelled`.
- Other requests, including `job.cancel`, are answered while a job runs.

There is one job per topic at a time. A second job on the same topic is
answered at once with `topic_busy`. Topic names are compared ignoring letter
case, because Windows folders do. `sources.add` and `sources.remove` on a
topic with a running job also get `topic_busy`. A compile started by the CLI
holds the topic's `.compile.lock` file, and a helper compile of that topic
then also fails with `topic_busy`.

`job.cancel` sets the job's cancel token and returns at once. The job stops at
its next checkpoint, which comes before every LLM call, search query and URL
fetch, and also while an LLM response streams. Its request is then answered
with a `cancelled` error. A cancelled compile leaves the previous wiki
untouched. A cancelled debate round writes nothing.

### Events

Events forward the core library's `Reporter` calls (see
`src/adversarial_wiki/reporting.py`). `side` is `"pro"`, `"con"` or `null`.

| `event` | `data` | Meaning |
|---|---|---|
| `stage` | `{"name", "message", "side"}` | A pipeline step starts or reports status. `name` is stable (for example `queries`, `search`, `fetch`, `compile`, `done`, `retrieve`, `retrieved`, `argue_pro`, `argue_con`, `assumptions`, `followup`); `message` is the line the CLI prints. In a compile, `done` comes once per side, after that side's new wiki has replaced the old one, in both modes. |
| `progress` | `{"name", "current", "total", "side"}` | Numeric progress: `fetch` source i of n and `compile` steps 1–5 per side, `articles` i of n, `debate` call 1–3. |
| `warning` | `{"message", "side"}` | A recoverable problem: a URL could not be fetched, a search query failed, no search results for one side, a stale lock taken over. |
| `log` | `{"message"}` | A verbatim block of CLI output, such as the formatted debate. |

## Methods

Parameters marked *optional* may be left out. Parameters typed `string|null`
also accept `null`. In results, `topic` is the topic name after validation
(surrounding spaces removed).

### `hello`

Handshake. Send it first to check that the helper speaks this protocol version.

- **Params:** none.
- **Result:** `{"protocol": 1, "version": "<adversarial-wiki package version>", "fake": bool}`
  - `fake` is true only when the helper was started with `--fake`.

### `configure`

Sets session settings. Only the parameters given change; `null` or `""`
resets one to its default. Everything is checked before anything changes.

- **Params:**
  - `api_key` *(optional, string|null)*: the OpenRouter API key. It is held in
    memory only and never written to disk, logs, results or errors. It must be
    20 to 512 characters, each a letter, digit, `-` or `_`, as OpenRouter keys
    (`sk-or-v1-...`) are. The restriction also means redacting the key can
    never change the JSON syntax of a protocol line. An Anthropic key
    (`sk-ant-...`) is refused with `invalid_params`: Anthropic keys no longer
    work, and one is never sent to OpenRouter.
  - `model` *(optional, string|null)*: the OpenRouter model id, such as
    `anthropic/claude-opus-4.6`. It may start with a letter, digit or `~` and
    use letters, digits and `. _ : @ / -`, up to 128 characters. The default is
    `ADVERSARIAL_WIKI_MODEL` if set, otherwise `anthropic/claude-opus-4.6`.
  - `topics_dir` *(optional, string|null)*: the absolute path of the folder
    that holds the topics. The default is `ADVERSARIAL_WIKI_TOPICS_DIR` if
    set, otherwise `./topics` relative to the helper's working directory.
- **Result:** `{"api_key_configured": bool, "model": "<effective model>", "topics_dir": "<effective path>"}`
- **Errors:** `invalid_params`.

`OPENROUTER_API_KEY` in the helper's environment, or in a `.env` file the CLI
loaded, is removed at start-up. The desktop app always supplies the key
through `configure`. The helper never reads `ANTHROPIC_API_KEY`.

### `key.check`

Checks the configured API key with one free request: `GET /api/v1/key`, which
describes the key, so no tokens are generated and nothing is billed. The
request waits at most 15 seconds and is not retried. It is
answered from a worker thread, so other requests are answered meanwhile, but
it is not a job: it sends no events and cannot be cancelled. The Settings
screen's "Test key" button uses it.

- **Params:** none.
- **Result:** `{"valid": true, "model": "<effective model>"}`
- **Errors:**
  - `missing_api_key`: no key is configured (answered at once; nothing is sent).
  - `invalid_api_key`: OpenRouter rejected the key (HTTP 401 or 403).
  - `rate_limited`, `network_error` (`data.timeout` is true for a timeout),
    `llm_error` (any other failure, with `data.status` when there is one).
  - `shutting_down`, `invalid_params`.
- In fake mode (`--fake`) every well-formed key is valid and nothing is sent.

### `topics.list`

- **Params:** none.
- **Result:** `{"topics_dir": "<path>", "topics": [<topic summary>, ...]}`, sorted by name ignoring case.
  - Each topic summary is `{"name", "mode", "compiled": {"pro": bool, "con": bool}, "last_compiled", "debates": int, "busy": bool}`.
  - `mode` is `"manual"` when `raw/` exists, `"auto"` when either side has a
    `sources.json`, and `null` otherwise (a topic that was never compiled).
  - `compiled` is true for a side with an `index.md`.
  - `last_compiled` is when the newer of the two `index.md` files was last
    written, as a UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`), or `null` when
    neither side is compiled.
  - `busy` is true while this helper runs a job on the topic.
- **Notes:** hidden entries, symlinks, files, and folders whose names are not
  valid topic names are skipped. A missing topics folder gives an empty list.

### `topics.get`

- **Params:** `topic` (string).
- **Result:** the topic summary plus:
  - `path`: the topic's folder.
  - `sides.<side>.compiled` (bool) and `sides.<side>.has_sources_json` (bool).
  - `sides.<side>.pages`: the `.md` file names in `wiki/<side>/`, sorted.
  - `sides.<side>.sources`: `[{"filename", "size"}]`, the source files in `raw/<side>/` (manual mode).
- **Errors:** `invalid_topic_name`, `topic_not_found`.

### `topics.create`

Creates the folder tree that `compile` creates. Manual mode creates
`raw/pro`, `raw/con`, `wiki/pro`, `wiki/con` and `debates/`; auto mode creates
the same without `raw/`.

- **Params:** `topic` (string), `mode` (`"manual"` or `"auto"`).
- **Result:** the topic summary.
- **Errors:**
  - `invalid_topic_name`: the name is empty, `.` or `..`, contains a path
    separator, a control character or any of `: * ? " < > |`, ends with a dot
    or a space, or is longer than 255 characters.
  - `invalid_topic_name` is also returned on every OS for a name Windows
    reserves: `CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`,
    `CONIN$`, `CONOUT$`, in any letter case, with or without an extension.
  - `topic_exists`: a topic of that name exists, ignoring letter case.

### `wiki.read`

Returns the text of one page of a side's wiki, such as `index.md`, `log.md`
or a concept page. Use the names `topics.get` lists in `sides.<side>.pages`.
It needs no network and no API key, and is answered inline.

- **Params:**
  - `topic` (string), `side` (`"pro"` or `"con"`).
  - `page` (string): one file name ending in `.md`, with the same rules as a
    source file name in `sources.add`.
- **Result:** `{"topic", "side", "page", "content", "modified"}`
  - `content` is the page's markdown. Bytes that are not valid UTF-8 are
    replaced with U+FFFD.
  - `modified` is the file's last write time as a UTC timestamp.
- **Errors:**
  - `page_not_found`: `wiki/<side>/<page>` does not exist, is not a regular
    file, or resolves to a path outside the topics folder (a symlinked page or
    side folder is never followed). `data` has `page` and `side`.
  - `io_error`: the page is larger than 4 MiB, or could not be read.
  - `invalid_params`, `invalid_topic_name`, `topic_not_found`.

All wiki text is model output grounded in fetched web pages. Treat it as
untrusted: the app sanitizes it before rendering.

### `sources.add`

Writes one manual source file into `raw/<side>/`. The main process reads the
file the user dropped, after checking that it is a regular file with a
supported extension, and sends its text. The helper never reads paths
supplied by the app. Adding a source also creates `raw/pro` and `raw/con` if
they are missing, so the topic becomes a manual topic.

- **Params:**
  - `topic` (string), `side` (`"pro"` or `"con"`).
  - `filename` (string): one file name ending in `.md`, `.txt` or `.url`. It
    must not start with a dot, contain path separators, control characters or
    `: * ? " < > |`, end with a dot or a space, use a Windows reserved name,
    or be longer than 200 characters.
  - `content` (string): UTF-8 text without NUL characters, at most 8 MiB. In a
    `.url` file, every line that is not blank or a `#` comment must be an
    `http://` or `https://` URL.
  - `replace` *(optional, bool, default false)*: overwrite an existing file
    of that name.
- **Result:** `{"topic", "side", "filename", "size"}`, where `size` is in UTF-8 bytes.
- **Errors:** `invalid_params`, `invalid_topic_name`, `topic_not_found`, `topic_busy`, `source_exists`.

### `sources.remove`

- **Params:** `topic` (string), `side` (`"pro"` or `"con"`), `filename` (string, same rules as `sources.add`).
- **Result:** `{"topic", "side", "filename", "removed": true}`
- **Errors:** `invalid_params`, `invalid_topic_name`, `topic_not_found`, `topic_busy`, `source_not_found`.

### `compile.start`

**Job.** Compiles both wikis, like `adversarial-wiki compile`. The topic
folders are created if missing, and the topic's `.compile.lock` is held for
the whole job.

- **Params:**
  - `topic` (string), `mode` (`"manual"` or `"auto"`).
  - `pro_stance`, `con_stance` *(optional, string|null, at most 2,000 characters)*:
    custom stance descriptions. Auto mode only; giving one in manual mode is
    `invalid_params`.
- **Result:** `{"topic", "mode", "sides": {"pro": <outcome>, "con": <outcome>}, "compiled": {"pro": bool, "con": bool}}`
- **Side outcomes:**
  - `compiled`: the side's wiki was rebuilt.
  - `no_sources`: manual mode, and the side has no source files, so it was
    skipped.
  - `no_search_results` or `no_content`: auto mode, and the search returned
    nothing or no result could be fetched. The side's previous wiki is kept.
- **Partial success:** when at least one side compiled, the job succeeds and
  the outcomes say which side did not.
- **Errors:**
  - `no_sources`: manual mode and neither side has sources.
  - `no_search_results`: auto mode, nothing compiled, and at least one side's
    search returned nothing. DuckDuckGo search is scraped and rate limited, so
    this happens at times. `data.sides` has the outcomes.
  - `no_source_content`: auto mode, nothing compiled, and results were found
    but none could be fetched. `data.sides` has the outcomes.
  - `missing_api_key`, `invalid_api_key`, `rate_limited`, `network_error`,
    `llm_error`, `topic_busy`, `wiki_swap_failed`, `cancelled`, `io_error`,
    `invalid_params`, `invalid_topic_name`.

### `debate.start`

**Job.** Runs the three-call debate, like `adversarial-wiki debate` without
the interactive loop. It writes `debates/<debate_id>/output.md` and
`state.json`. Asking the same question again creates `<slug>-2` and so on; an
earlier debate is never overwritten.

- **Params:** `topic` (string), `question` (string, non-empty, at most 4,000 characters).
- **Result:** `{"debate": <debate>}`
- **Errors:** `topic_not_found`, `wiki_not_compiled` (both returned at once),
  `missing_api_key`, `invalid_api_key`, `rate_limited`, `network_error`,
  `llm_error`, `topic_busy`, `cancelled`, `invalid_params`, `invalid_topic_name`.

A `<debate>` object has these fields:

- `debate_id`: the folder name under `debates/`, to pass back to other methods.
- `topic` and `question`.
- `status`: `"open"` while rounds remain, `"complete"` at the round limit.
- `created`, `updated`: UTC timestamps, `YYYY-MM-DDTHH:MM:SSZ`.
- `max_rounds` (10), `rounds_remaining`, and `next_round` (the number of the
  next answered round, which starts at 2).
- `pro_argument`, `con_argument`, `assumptions`: markdown text.
- `latest_questions`: the questions to answer next. After the initial debate
  this is the assumptions text, which ends with three questions; after a
  round it is that round's follow-up questions.
- `rounds`: `[{"round", "answer", "questions"}]`, one per answered round.
- `pro_articles`, `con_articles`: slugs of the wiki articles used.

All text in a debate is model output grounded in fetched web pages. Treat it as
untrusted: the app must sanitize it before rendering (issues D and G).

### `debate.answer`

**Job.** Runs one clarifying round of a saved debate, also after a restart. It
appends the round to `output.md` in the CLI's format and updates `state.json`.

- **Params:** `topic` (string), `debate_id` (string), `answer` (string, non-empty, at most 20,000 characters).
- **Result:** `{"debate": <debate>}`, the updated debate.
- **Errors:** `debate_not_found`, `debate_state` (no `state.json`, damaged
  state, round limit reached, or a round already in progress elsewhere),
  `missing_api_key`, `invalid_api_key`, `rate_limited`, `network_error`,
  `llm_error`, `topic_busy`, `cancelled`, `invalid_params`,
  `invalid_topic_name`, `topic_not_found`.

### `debate.list`

- **Params:** `topic` (string).
- **Result:** `{"topic", "debates": [<entry>, ...]}`, sorted by `debate_id`.
  - An entry is `{"debate_id", "question", "status", "rounds", "rounds_remaining", "created", "updated", "resumable"}`.
  - A debate saved without `state.json` (by an older version), or with a
    damaged one, is listed with `resumable: false`.
  - For such a debate, `question` is read from `output.md` and `status`,
    `rounds`, `created` and `updated` are `null`.
- **Errors:** `invalid_topic_name`, `topic_not_found`.

### `debate.get`

- **Params:** `topic` (string), `debate_id` (string).
- **Result:** `{"topic", "debate_id", "resumable", "debate": <debate>|null, "output": "<output.md text>"}`
  - `debate` is `null` for a debate saved without `state.json`.
  - `output` is the full markdown file and is untrusted text.
- **Errors:** `debate_not_found` (including an id that is not a plain folder
  name, such as `../x`), `debate_state` (damaged `state.json`),
  `invalid_topic_name`, `topic_not_found`.

### `lint.run`

Runs the same checks as `adversarial-wiki lint`. It needs no network and no
API key, and is answered inline (it is not a job).

- **Params:** `topic` (string).
- **Result:** `{"topic", "passed": bool, "sides": {"pro": {"passed": bool, "issues": [string], "details": [{"message": string, "page": string|null}]}, "con": {...}}}`
  - `issues` lists each issue exactly as the CLI prints it after `  - `, in
    the CLI's order.
  - `details` has one entry per issue, in the same order: `message` is the
    same text, and `page` is the file name of the existing wiki page in
    `wiki/<side>/` the issue was found in or is about (`index.md` for a broken
    link there, the article for an orphaned page or a frontmatter problem).
    `page` is `null` for an issue about the folder, a missing `index.md`, or
    `sources.json`. Page names and messages come from the wiki and are
    untrusted text.
- **Errors:** `invalid_topic_name`, `topic_not_found`.

### `job.cancel`

- **Params:** `job` (string or integer): the `id` of the request that started the job.
- **Result:** `{"job": <id>, "cancelling": true}`. The job's own request is
  answered later with `cancelled`, or with its result if it finished first.
- **Errors:** `job_not_found` (no running job has that id, for example
  because it already finished).

## Error codes

| Code | When |
|---|---|
| `parse_error` | The line is not valid UTF-8 JSON (truncated, garbage, `NaN`, nested too deeply). `id` is `null`. |
| `invalid_request` | The JSON is not a request object: not an object, a missing or bad `id`, a non-string `method`, an unknown member, a line over 16 MiB, or an id already used by a running job. |
| `method_not_found` | Unknown `method`; `data.method` echoes it, truncated to 100 characters. |
| `invalid_params` | `params` is not an object, or a parameter is unknown, missing, of the wrong type or invalid; `data.param` names it. |
| `missing_api_key` | A model call was needed but no key was configured. |
| `invalid_api_key` | OpenRouter rejected the key (HTTP 401, or 403 on `key.check`); `data.status` is the status. |
| `rate_limited` | OpenRouter rate limit (HTTP 429, or a 429 error inside the stream); `data.status` is 429, and `data.retry_after` (seconds) is included when OpenRouter sent a `Retry-After` header. |
| `network_error` | OpenRouter could not be reached, or the connection dropped before the response finished; `data.timeout` is true for a timeout. |
| `llm_error` | Any other OpenRouter failure, including an error the provider reported inside a 200 response (`data.status` when there is one), or a response with no text. The message is a fixed sentence, never upstream error text. |
| `no_search_results` | Auto compile: the web search returned nothing and nothing compiled; `data.sides` has the outcomes. |
| `no_source_content` | Auto compile: no search result could be fetched and nothing compiled; `data.sides` has the outcomes. |
| `no_sources` | Manual compile: neither side has source files. |
| `invalid_topic_name` | The topic name is unsafe or not portable, including the Windows reserved names. |
| `topic_not_found` | The topic folder does not exist. |
| `topic_exists` | `topics.create` for a name that exists, ignoring case; `data.topic` is the existing name. |
| `topic_busy` | The topic already has a job in this helper (`data.topic`, `data.job`, `data.method`), or another process holds its compile lock. |
| `wiki_not_compiled` | `debate.start` before both wikis have an `index.md`. |
| `wiki_swap_failed` | A new wiki was built but could not replace the old one (on Windows, usually a file open in another program). The message names the folder. |
| `source_exists` | `sources.add` for a file that exists, without `replace`. |
| `source_not_found` | `sources.remove` for a file that does not exist. |
| `page_not_found` | `wiki.read` for a page that does not exist or is not a regular file; `data` has `page` and `side`. |
| `debate_not_found` | No debate with that id, or the id is not a plain folder name. |
| `debate_state` | The debate cannot take a round: no or damaged `state.json`, round limit reached, empty answer, or another round in progress. |
| `job_not_found` | `job.cancel` for an id with no running job. |
| `shutting_down` | A job was requested after the helper began shutting down. |
| `cancelled` | The job was cancelled by `job.cancel` or by shutdown. |
| `io_error` | A file operation failed (permissions, disk full). |
| `wiki_error` | Any other error the core library raises on purpose. |
| `internal` | An unexpected bug. The message is generic; the traceback goes to the helper's stderr log. |

## Output hygiene and secrets

- **stdout:** only protocol messages are written to stdout. At start-up the
  helper keeps a private duplicate of file descriptor 1 for the protocol, then
  points descriptor 1 and `sys.stdout` at stderr. A stray `print()` or a C
  library writing to stdout therefore lands in the log, not in the protocol
  stream.
- **stderr:** all logs go to stderr. The main process should collect them for
  diagnostics and never parse them.
- **API key:**
  - The key exists only in the helper's memory.
  - Every byte written to stdout or stderr passes through a filter that
    replaces any key this process has been given with `[redacted]`. Results
    and errors never include it.
  - An invalid key is rejected without echoing it.
  - Contract tests scan stdout and stderr for the configured key, including
    when the fake SDK puts the key in its error messages.
- **Untrusted content:** fetched web pages and the LLM output built from them
  are untrusted. The helper only returns that content as data and never runs
  it. Rendering safety is enforced in the app (issues D and G).

## Versioning

The `protocol` number from `hello` changes only for incompatible changes:
removing or renaming a method, parameter, result field, event or error code,
or changing what one means. New optional parameters, new result fields, new
events and new error codes may be added within version 1, so clients must
ignore fields they do not know.

## Not in version 1

- **Streaming argument text:** debate arguments are not streamed token by
  token. Optional for issue I.
