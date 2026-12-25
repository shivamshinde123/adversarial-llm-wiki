# AGENTS.md

Guidance for coding agents working in this repository. `CLAUDE.md` has the full project description: the CLI, the folder layout, the compiler and debate pipeline, and the key invariants. Read it first; the rules here and there are the same.

## Key Invariants

- Retrieval is index-first: read `index.md`, ask the model which articles are relevant, load only those. Never pass all wiki files to the model at once.
- Every debate has three parts: pro argument, con argument and the hidden-assumption layer. Never fewer.
- Wiki pages use `[[wiki-links]]` so a wiki folder opens in Obsidian as a graph.
- `raw/` exists only in manual mode; auto mode saves no raw files.
- The model writes all wiki content; users and agents do not hand-edit wiki files.

## Desktop App

`desktop/` is a Windows x64 Electron app over the same Python core. The renderer talks only to the preload's `window.wiki` API, the preload only to checked IPC handlers in the main process, and the main process is the only client of the Python helper (`adversarial-wiki serve --stdio`, `server.py`). See `docs/architecture.md` for the layers, `docs/sidecar-protocol.md` for the helper protocol and `desktop/SECURITY.md` for the security baseline.

```bash
uv run pytest                          # Python core, CLI and helper (all model/network calls mocked)
cd desktop && npm ci && npm run check  # typecheck, node --test, build
```

### Desktop invariants

The core invariants above hold for the app too. In particular:

- **Index-first retrieval:** debates in the app go through `debate.py` (`start_debate`, `answer_round`), which reads `index.md` first and loads only the articles it names. Never send whole wikis to the model.
- **Three-part debate output:** every debate has the pro argument, the con argument and the hidden-assumption layer, in `output.md` in the CLI's format plus `state.json`. The desktop app's Past debates screen shows all three.
- **`[[wiki-links]]`:** the app reads and writes the same Obsidian-style links; the renderer resolves them the way `lint` does and opens them in the app.
- **No `raw/` in auto mode:** the app creates `raw/pro` and `raw/con` only for manual topics and never saves fetched pages.
- **Same files as the CLI:** the app reads and writes the CLI's `topics/` layout. CLI flags, console output and the on-disk format do not change for the app.

### Helper protocol rules

- stdout carries protocol messages only (NDJSON); logs go to stderr.
- A new or changed method, parameter, event or error code is documented in `docs/sidecar-protocol.md` in the same change; `tests/test_server.py` fails when the document and server disagree. Incompatible changes bump the protocol version.
- The API key reaches the helper only through `configure` on stdin and is redacted from everything it writes. The helper ignores `OPENROUTER_API_KEY` and `.env`. Never put the key in argv, the environment, files other than the encrypted `api-key.bin`, logs or replies to the renderer.
- The helper opens no network port and never reads a path the app supplies for source content (`sources.add` takes a name and text).
- Fake mode (`--fake`) is for tests and the CI smoke test only.

### Renderer and IPC rules

- Wiki, debate and lint text is untrusted model output: render markdown only through `wiki-markdown.ts` (markdown-it with `html: false` plus DOMPurify), and everything else with `textContent`. Keep the strict CSP; no inline script, `eval` or remote content.
- Every IPC channel checks the sender and validates every argument; errors reach the page only as fixed messages. A new channel or screen updates `desktop/SECURITY.md` in the same change.
- OpenRouter is the only provider (no Anthropic fallback); the model is an OpenRouter id, configurable, and defaults to `anthropic/claude-opus-4.6` in both `llm.py` and `settings-contract.ts`. Anthropic keys (`sk-ant-...`) are refused and never sent.
- Tests never call OpenRouter or the web: use mocks, the stub helper or the helper's fake mode.
- Builds stay unsigned, per-user NSIS for Windows x64, with no auto-update. electron-builder never publishes (`--publish never`, `publish: null`); the only publishing is the rolling `latest-build` GitHub Release, which `.github/workflows/latest-build.yml` refreshes from a green `master` build's CI artifacts. The installer workflow itself stays read-only.

## graphify

This project has a graphify knowledge graph at graphify-out/.

Rules:
- Before answering architecture or codebase questions, read graphify-out/GRAPH_REPORT.md for god nodes and community structure
- If graphify-out/wiki/index.md exists, navigate it instead of reading raw files
- For cross-module "how does X relate to Y" questions, prefer `graphify query "<question>"`, `graphify path "<A>" "<B>"`, or `graphify explain "<concept>"` over grep — these traverse the graph's EXTRACTED + INFERRED edges instead of scanning files
- After modifying code files in this session, run `graphify update .` to keep the graph current (AST-only, no API cost)
