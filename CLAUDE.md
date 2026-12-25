# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Adversarial Wiki is a CLI tool (with a Windows desktop app over the same core, see [Desktop App](#desktop-app)) that takes two opposing sets of sources on any topic, compiles two separate wikis (one per perspective), and runs a structured debate between them when the user asks a question. The key output is not just two arguments — it is the hidden assumption each side is making that the other side is not explicitly challenging. Inspired by Karpathy's LLM Wiki pattern, extended with adversarial debate and assumption surfacing.

## CLI Interface

```bash
adversarial-wiki compile --topic "topic-name" --manual
adversarial-wiki compile --topic "topic-name" --auto
adversarial-wiki compile --topic "topic-name" --auto --pro "stance A" --con "stance B"
adversarial-wiki debate --topic "topic-name" --question "your question"
adversarial-wiki lint --topic "topic-name"
adversarial-wiki serve --stdio   # desktop helper process (NDJSON on stdio)
```

`serve --stdio` (also `python -m adversarial_wiki.server`) is the desktop app's helper process, in `server.py`. stdout carries protocol messages only and logs go to stderr. The API key comes only from the `configure` message and is redacted from all output. `docs/sidecar-protocol.md` is the protocol specification, and `tests/test_server.py` checks that it lists exactly the implemented methods and error codes.

## Folder Structure

All folders are created automatically. Users never create folders manually.

**Manual mode:**
```
topics/[topic-name]/
  raw/pro/          ← user drops source files here
  raw/con/
  wiki/pro/
    index.md
    concept pages...
  wiki/con/
    index.md
    concept pages...
  debates/[question-slug]/output.md
```

**Auto mode** (no `raw/` folder):
```
topics/[topic-name]/
  wiki/pro/
    sources.json
    index.md
    concept pages...
  wiki/con/
    sources.json
    index.md
    concept pages...
  debates/[question-slug]/output.md
```

## Architecture

### Two Modes

- **--manual**: User manually sorts sources into `raw/pro/` and `raw/con/`. System reads those and compiles two wikis.
- **--auto**: User gives a topic and optional stance descriptions. System autonomously searches the web, reads sources on the fly, and compiles wikis directly. No raw files are saved.

### Wiki Structure (each side)

- `index.md` — master index with 2-3 sentence summary per article. **Read this first** on every question to identify relevant articles before loading anything else.
- Individual concept pages (one per major idea), using `[[wiki-links]]` syntax for Obsidian compatibility
- `log.md` — tracks what was compiled and when
- Contradiction flags when sources within the same side disagree

In auto mode, every article has YAML frontmatter listing which URLs contributed to it. `sources.json` per side tracks all sources across the entire compilation with `used_in` fields.

### Debate Engine (Three Sequential LLM Calls)

1. **Pro argues**: reads `index.md` → identifies relevant `wiki/pro/` articles → reads only those → generates strongest pro argument with article citations
2. **Con argues**: same process from `wiki/con/`
3. **Hidden assumption surfacer**: takes both arguments → finds the underlying assumption each side makes that the other does not challenge → generates 3 clarifying questions. Never picks a winner.

### Clarifying Questions Loop

After the initial debate output, the system enters a loop:
- User answers one or more clarifying questions
- LLM appends answers to `output.md` under `## Your Answers`
- LLM generates 3 new questions grounded in wiki knowledge + user's answers so far
- Loop continues until user types `stop` or `exit`
- Every round is appended — nothing is ever overwritten
- Re-asking a question creates `debates/[question-slug]-2/` (then `-3`, ...) instead of replacing the earlier debate
- `state.json` beside `output.md` makes a debate resumable: `start_debate()` / `answer_round()` / `load_debate()` in `debate.py`; the CLI loop takes each round through the same code

### Safe writes

- `compile_wiki` and `run_research` build each side in `wiki/<side>.staging/` and swap it in only on success (`fsops.staged_dir`); a failed or cancelled compile leaves the previous wiki intact and stale pages are dropped
- Renames retry with backoff on Windows sharing violations (`fsops.retry_os`)
- `topics/<topic>/.compile.lock` (`locking.topic_lock`) is an OS file lock held for the whole compile; a second compile fails fast with `TopicLocked`, and a lock left by a crashed process is taken over with a warning

### Output Format (`debates/[question-slug]/output.md`)

```
# Question
## Wiki A Argues        ← with citations to specific wiki articles
## Wiki B Argues        ← with citations to specific wiki articles
## Hidden Assumptions
  ### Wiki A assumes:
  ### Wiki B assumes:
## Before You Decide, Answer These
  1. 2. 3.
---
## Round 2
  ### Your Answers
  ### New Questions Based On Your Answers
  1. 2. 3.
[continues until stop/exit]
---
## Sources
```

## Key Invariants

- The system never passes all wiki files to the LLM at once — always reads `index.md` first, then only the identified relevant articles.
- LLM writes and maintains all wiki content. Users never manually edit wiki files.
- `[[wiki-links]]` syntax is used throughout so the wiki folder opens in Obsidian as a navigable graph.
- The debate output always has three parts: pro argument, con argument, hidden assumption layer. Never fewer.
- `raw/` folder does not exist in auto mode. In manual mode, `raw/` is the source of truth and no `sources.json` is needed.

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
