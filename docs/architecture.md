# Architecture

Adversarial Wiki has one core and two front ends:

- **The Python core** (`src/adversarial_wiki/`) compiles the two wikis, runs debates and checks wiki health. It
  reads and writes the `topics/` folder described in the [README](../README.md#folder-structure).
- **The command-line tool** (`adversarial-wiki compile/debate/lint`, in `cli.py`) calls the core directly.
- **The Windows desktop app** (`desktop/`) is an Electron shell that runs the same core as a helper process.

Both front ends write the same files in the same layout, so a topic made by one opens in the other.

## Desktop app at a glance

```
┌──────────────────────── Electron app ────────────────────────┐
│                                                              │
│  Renderer (app://wiki)        Preload            Main process │
│  page, screens, markdown ──▶  window.wiki  ──▶  IPC handlers  │
│  sandboxed, no Node           checks every      check sender, │
│  strict CSP                   call and reply    validate args │
│                                                      │       │
└──────────────────────────────────────────────────────┼───────┘
                                                       │ NDJSON over stdin/stdout
                                                       ▼
                                   Python helper (adversarial_wiki.server)
                                   bundled CPython 3.12, no network port
                                                       │
                              ┌────────────────────────┼──────────────────────┐
                              ▼                        ▼                      ▼
                     OpenRouter API           DuckDuckGo search and      topics/ folder
                     (compile, debate,        page fetches (auto mode    in the workspace
                     Test key)                and .url sources)
```

### Renderer

The page the user sees (`desktop/src/renderer/`): the start screen and topic list, a topic's Both sides,
Both wikis, Sources and building, Past debates and Check for issues screens, Settings and first run. It is served from inside the app's ASAR on the custom `app://wiki` scheme,
runs sandboxed with context isolation and no Node.js, and has a strict Content Security Policy (no remote
content, no inline script, no `eval`, `connect-src 'none'`). It cannot read files, start processes or
reach the network. Everything it does goes through `window.wiki`.

Wiki pages, debate arguments and health issues are model output built from web pages, so the renderer
treats them as hostile. Markdown is rendered by markdown-it with raw HTML off, then sanitized by DOMPurify
with an allowlist; every link is rewritten so that a `[[wiki-link]]` opens a page in the app, an
`http(s)` link opens in the browser only after the user confirms the exact URL, and any other link is inert
text. Everything else is set with `textContent`.

### Preload

`desktop/src/preload/preload.ts` exposes one frozen object, `window.wiki`, through `contextBridge`. It is the
only API the page has. It never hands the page `ipcRenderer`, channel names or Electron objects. It checks
the arguments of each call, rebuilds each reply from the fields it expects, and passes events on as plain
data. The page cannot pass a filesystem path: workspaces and source files are chosen in main-process
dialogs, and dropped files are resolved by the preload with `webUtils.getPathForFile`.

### Main process

`desktop/src/main/` owns the window, the session and every privileged action:

- **Lock-down:** navigation, new windows, webviews and permission requests are refused; only `app://wiki`
  assets load; `shell.openExternal` runs only for a confirmed `http(s)` URL.
- **IPC:** every handler first checks that the call came from the main frame of the app's own window on
  `app://wiki`, then validates every argument. Failures reach the page only as a generic error or a fixed
  reason code with a fixed message; paths, stack traces and upstream error text stay in the main-process
  log.
- **Settings and the key:** non-secret settings are in `<userData>/settings.json`. The OpenRouter API key is
  encrypted with Electron `safeStorage` (DPAPI on Windows) in `<userData>/api-key.bin` and is never sent
  back to the page.
- **Services:** the topic library, source copying and compile jobs, debate jobs and history, and health
  checks. Each one turns a validated page request into helper requests.
- **Helper lifecycle:** starts the helper at launch, sends it the key and settings with `configure`,
  restarts it with backoff if it crashes and stops it on quit.

### Python helper

`adversarial-wiki serve --stdio`, or `python -I -m adversarial_wiki.server` (`src/adversarial_wiki/server.py`).
In the installed app it runs from the bundled Windows embeddable CPython 3.12 with the dependencies locked
in `uv.lock`, so the user needs no Python. The main process is its only client. It calls the same core
functions as the CLI: `compile_wiki` and `run_research` for compiling, `start_debate`, `answer_round` and
`load_debate` for debates, and the lint checks for health.

## Helper protocol summary

The full specification is [`docs/sidecar-protocol.md`](sidecar-protocol.md); `tests/test_server.py` checks
that it lists exactly the methods and error codes the server implements. In short:

- **Transport:** newline-delimited JSON on the helper's stdin and stdout. No network port, no auth token.
  stdout carries protocol messages only; logs go to stderr.
- **Messages:** requests `{"id", "method", "params"}`, then one response with `result` or `error`
  (`code`, `message`, `data`). Long operations (`compile.start`, `debate.start`, `debate.answer`) are jobs:
  they send `stage`, `progress`, `log` and `warning` events tagged with the request `id` before their final
  response, and `job.cancel` stops them at the next checkpoint.
- **Methods:** `hello` (protocol version), `configure` (key, model, topics folder), `key.check`,
  `topics.list/get/create`, `wiki.read`, `sources.add/remove`, `compile.start`, `debate.start/answer/list/get`,
  `lint.run` and `job.cancel`.
- **Errors:** a fixed set of codes (`missing_api_key`, `invalid_api_key`, `rate_limited`, `network_error`,
  `topic_busy`, `cancelled`, ...) that the app maps to plain sentences.
- **Rules for changes:**
  - The protocol version changes only for incompatible changes; new optional parameters, result fields,
    events and error codes may be added within version 1, and clients ignore fields they do not know.
  - A new method or error code is added to `docs/sidecar-protocol.md` in the same change, or
    `tests/test_server.py` fails.
  - The key arrives only in `configure` and is redacted from everything the helper writes. The helper
    ignores `OPENROUTER_API_KEY` and `.env`.
  - The helper never reads a path the app supplies for source content: `sources.add` takes the file's name
    and text.
  - Fake mode (`--fake`) exists only for tests and the CI smoke test; the app never starts it otherwise.

## Security model

The threat model and the status of each item of Electron's security checklist are in
[`desktop/SECURITY.md`](../desktop/SECURITY.md). The main points:

- **What is untrusted:** fetched web pages, and the wiki pages and debate text the model writes from them. A
  page can carry a prompt injection.
- **What the app protects:** a hostile page must not be able to run script in the app, reach Node.js or the
  operating system, load remote content, navigate the window, open arbitrary URLs or read the API key. The
  CSP, the sandbox, the sanitizer, link rewriting, the checked IPC surface and the confirmed external-link
  flow enforce that.
- **What it does not protect:** the core sends fetched text to the model with no prompt-level defence, so a
  prompt injection can still change what the wiki or a debate says. The app makes that text inert; it does
  not make it true. Read wiki and debate text as claims from the web.
- **The key:** typed by the user into Settings, encrypted at rest, sent to the helper only on stdin, never
  in argv, the environment, logs or replies to the page. DPAPI protects it from other Windows users and
  other machines, not from other programs running as the same user.
- **Builds:** unsigned per-user NSIS installer for Windows x64, no administrator rights, Electron fuses set
  at package time and no auto-update. CI builds the installer, records its SHA-256 and smoke-tests it as a
  standard user. The only publishing is the rolling `latest-build` GitHub Release, which the `Latest build`
  workflow refreshes, unchanged, from a `master` commit that passed every check.

## Files on disk

| What | Where |
|---|---|
| Topics (wikis, sources, debates) | The workspace's `topics` folder; by default `Documents\Adversarial Wiki\topics` |
| Settings (workspace, model) | `%APPDATA%\Adversarial Wiki\settings.json` |
| Encrypted API key | `%APPDATA%\Adversarial Wiki\api-key.bin` |
| Main-process log | `%APPDATA%\Adversarial Wiki\logs\main.log` (Settings → Open logs) |
| Installed program | Under `%LOCALAPPDATA%\Programs` (per user) |

Uninstalling removes the program but keeps the settings folder and the workspace.

## Command-line compatibility

The desktop app does not change the CLI. `adversarial-wiki compile/debate/lint` keep their flags, console
output and on-disk layout, and the Python test suite runs unchanged. Point the CLI at the app's workspace
with `--topics-dir` (or `ADVERSARIAL_WIKI_TOPICS_DIR`) to work on the same topics from both. A compile takes
the topic's `.compile.lock` whether it runs in the CLI or the app, so the two never compile one topic at the
same time.
