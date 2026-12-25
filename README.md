<img src="desktop/assets/icon/icon.svg" alt="Adversarial Wiki icon: a circle split into a gray half and a tan half" width="72" height="72">

# Adversarial Wiki

[![Python tests](https://github.com/shivamshinde123/adversarial-llm-wiki/actions/workflows/python-tests.yml/badge.svg?branch=master)](https://github.com/shivamshinde123/adversarial-llm-wiki/actions/workflows/python-tests.yml?query=branch%3Amaster)
[![Desktop CI](https://github.com/shivamshinde123/adversarial-llm-wiki/actions/workflows/desktop-ci.yml/badge.svg?branch=master)](https://github.com/shivamshinde123/adversarial-llm-wiki/actions/workflows/desktop-ci.yml?query=branch%3Amaster)
[![Windows installer](https://github.com/shivamshinde123/adversarial-llm-wiki/actions/workflows/windows-installer.yml/badge.svg?branch=master)](https://github.com/shivamshinde123/adversarial-llm-wiki/actions/workflows/windows-installer.yml?query=branch%3Amaster)
[![Latest build](https://github.com/shivamshinde123/adversarial-llm-wiki/actions/workflows/latest-build.yml/badge.svg)](https://github.com/shivamshinde123/adversarial-llm-wiki/actions/workflows/latest-build.yml)

Two opposing knowledge bases that debate each other — and surface the hidden assumptions neither side is explicitly challenging.

Inspired by Karpathy's LLM Wiki pattern, extended with adversarial debate and assumption surfacing.

---

## Latest build

[![The desktop app's Both sides view: a question as the heading, Side A's claims on a cool gray half, Side B's on a warm tan half, each side's hidden assumption, then three questions and an answer box. Example data.](https://github.com/shivamshinde123/adversarial-llm-wiki/releases/latest/download/adversarial-wiki-split-screen.png)](https://github.com/shivamshinde123/adversarial-llm-wiki/releases/latest)

*The current `master` build of the desktop app, captured by CI from the real renderer with generic example
data (no model was called). It updates by itself with every build.*

**[Download the latest Windows x64 installer](https://github.com/shivamshinde123/adversarial-llm-wiki/releases/latest/download/adversarial-wiki-win-x64-unsigned-setup.exe)**
(unsigned, Windows 10/11, per user) · [`SHA256SUMS`](https://github.com/shivamshinde123/adversarial-llm-wiki/releases/latest/download/SHA256SUMS) ·
[release page with the commit, date and SHA-256](https://github.com/shivamshinde123/adversarial-llm-wiki/releases/latest)

The installer is **not code-signed**, so Windows warns you before it runs: check the SHA-256 first, as described
in [Get the installer](#get-the-installer). You need your own [OpenRouter](https://openrouter.ai/keys) API key,
entered in the app's **Settings**.

These links always point at the newest `master` commit that passed every check. The
[`Latest build`](.github/workflows/latest-build.yml) workflow republishes that commit's CI installer and
screenshot as the rolling [`latest-build`](https://github.com/shivamshinde123/adversarial-llm-wiki/releases/tag/latest-build) release, under the same file names
each time, so this README never needs editing. It is a build channel, not a versioned release: the app's version
stays 0.1.0, and nothing updates itself.

---

## What it does

Given any topic, Adversarial Wiki:

1. **Compiles two wikis** — one for each perspective — from your sources (manual mode) or by researching the web autonomously (auto mode).
2. **Debates them** — when you ask a question, the pro wiki argues its strongest case, the con wiki argues its strongest case, and a third LLM call surfaces the hidden assumption each side is making that the other side never challenges.
3. **Deepens your thinking** — after the initial debate, an interactive loop generates progressively targeted clarifying questions based on your answers and the wiki knowledge, appending every round to the output file.

The output is never a winner declaration. It is a structured map of the disagreement, designed to help you make a better decision.

---

## Detailed Documentation

[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/shivamshinde123/adversarial-llm-wiki)

- [Architecture](docs/architecture.md): the core, the command line and the desktop app, and how they fit together
- [Helper protocol](docs/sidecar-protocol.md): how the desktop app talks to the Python core
- [Desktop app](desktop/README.md) and its [security baseline](desktop/SECURITY.md)

---

## Desktop app (Windows)

The same tool is also a Windows desktop app: browse both wikis side by side, add sources, compile, debate
and check wiki health without a terminal. It ships its own Python, so nothing else needs to be installed. It
reads and writes the same `topics/` folders as the command line. How it is built is in
[`docs/architecture.md`](docs/architecture.md); the screens are described in
[`desktop/README.md`](desktop/README.md).

Version 1 is for **Windows 10 or 11, x64** (CI builds and smoke-tests it on Windows Server 2025), installs for the current user only and needs no administrator
rights. The installer is **not code-signed**, and the app does not update itself.

### Get the installer

Download the installer of the latest `master` build, and its checksums, from the rolling
[`latest-build`](https://github.com/shivamshinde123/adversarial-llm-wiki/releases/latest) release:

- [`adversarial-wiki-win-x64-unsigned-setup.exe`](https://github.com/shivamshinde123/adversarial-llm-wiki/releases/latest/download/adversarial-wiki-win-x64-unsigned-setup.exe), the unsigned
  per-user installer
- [`SHA256SUMS`](https://github.com/shivamshinde123/adversarial-llm-wiki/releases/latest/download/SHA256SUMS), the SHA-256 of the installer, `build-info.json` and the screenshot
- [`build-info.json`](https://github.com/shivamshinde123/adversarial-llm-wiki/releases/latest/download/build-info.json), the commit, tool versions and CI run it was built from

The release is replaced automatically whenever a commit on `master` passes the Windows installer, Desktop CI
and Python tests workflows. The release page names that commit and gives the installer's SHA-256. The installer
is the one CI built and smoke-tested for that commit, renamed only; it is not rebuilt or changed.

Check that the installer is the one CI built. In PowerShell, in the download folder:

```powershell
Get-FileHash -Algorithm SHA256 .\adversarial-wiki-win-x64-unsigned-setup.exe
Get-Content .\SHA256SUMS
```

The hash must match the installer's line in `SHA256SUMS` and the SHA-256 on the release page. If they differ,
delete the file and do not run it.

Every CI run also keeps its build as a workflow artifact for 14 days (**Actions → Windows installer**, signed in
to GitHub), named `adversarial-wiki-<version>-<commit>-win-x64-unsigned`, with the installer under its original
name `adversarial-wiki-<version>-win-x64-setup.exe`. Use that for a build of a pull request or an older commit.

### Install

Run the setup file. Because it is unsigned, Windows warns you before it runs:

- **Browser:** "not commonly downloaded" or similar. Choose **Keep**.
- **SmartScreen:** "Windows protected your PC". Choose **More info**, then **Run anyway**. Only do this
  after the hash check above.
- **Microsoft Defender** may flag files in the bundled Python runtime, since most of its third-party files
  are unsigned. CI scans the packaged app with Defender and fails if Defender reports a threat, but that
  does not make a local warning wrong; decide for yourself.
- **Smart App Control** (Windows 11), when it is on, can block unsigned apps with no option to run them
  anyway. The app cannot be used on such a machine unless you turn Smart App Control off, which is your
  own security decision.

The installer runs without questions, installs under `%LOCALAPPDATA%\Programs` and adds **Adversarial
Wiki** to the Start menu. It does not start the app; open it from the Start menu.

### First run

1. **Workspace:** choose where topics live. The default is `Documents\Adversarial Wiki`, with a `topics`
   folder inside. You can pick another folder; if you pick a folder named `topics`, such as the `topics`
   folder of a command-line checkout, the app uses it as it is.
2. **API key:** paste your OpenRouter API key, or skip. Browsing, reading past debates and health checks
   work without a key; compiling and debating need one. You can add, replace, test or remove the key later
   in **Settings**, which also sets the model (default `anthropic/claude-opus-4.6`; any OpenRouter model id).
   See [Model provider: OpenRouter](#model-provider-openrouter).
3. On the start screen, type what you are deciding, choose **Search the web for me** or **I'll add my own
   files**, and start. The app builds both sides (after you add files, if you chose your own), then opens
   the topic on **Both sides**, where you can ask both sides a question. **Read both wikis**, **Sources and
   building**, **Past debates** and **Check for issues** are one click away from there. Topic folders and
   files keep their formats, so a workspace from an earlier version or the command line needs no
   migration.

### Where your data is

| What | Where |
|---|---|
| Topics: sources, wikis, debates | The workspace's `topics` folder, by default `Documents\Adversarial Wiki\topics` |
| Settings (workspace, model) | `%APPDATA%\Adversarial Wiki\settings.json` |
| API key, encrypted | `%APPDATA%\Adversarial Wiki\api-key.bin` |
| Log | `%APPDATA%\Adversarial Wiki\logs\main.log` (**Settings → Open logs**) |

To uninstall, find **Adversarial Wiki** under Windows **Settings → Apps** (Installed apps, or Apps &
features on Windows 10) and choose **Uninstall**. That
removes the program only: your workspace and the `%APPDATA%\Adversarial Wiki` folder stay. Remove the key
in the app first, or delete that folder afterwards, if you want the encrypted key gone as well.

### API key handling

- You enter the key yourself in the app. The app never reads `OPENROUTER_API_KEY` or `.env`; those are for
  the command line.
- The key is encrypted with Windows DPAPI (through Electron `safeStorage`) and stored in `api-key.bin`.
  The page you see never gets it back; it is passed to the bundled Python process only on its standard
  input, never on the command line, in the environment or in logs.
- **Test key** in Settings makes one request (`GET /api/v1/key`, which describes the key) and generates no
  tokens.
- Model calls are billed to your OpenRouter account as with the command line. Each compile and each
  debate round makes several calls; the default model is one of the more expensive ones.
- **Anthropic keys no longer work.** A key saved by an earlier version of the app was an Anthropic key; on
  the first start after the update the app deletes it, never sends it anywhere, and Settings asks for an
  OpenRouter key.
- DPAPI stops other Windows users and other machines from decrypting the key. It does **not** stop other
  programs running as your own Windows user, which can ask DPAPI to decrypt it.

### Offline

The app needs no network to open, browse wikis, read past debates, run health checks, or add and remove
manual sources. **Compile** and **Ask** are turned off, with the reason shown, while Windows reports no
network connection or no key is set. Links in wikis open in your browser only after you confirm the exact
address.

### Using the app and the command line together

They share the file format, so topics made by either open in the other with no migration. Point the CLI
at the app's topics folder: the `topics` folder inside the workspace that **Settings** shows, or the
workspace itself if you picked a folder named `topics`. With the default workspace:

```powershell
adversarial-wiki lint --topic "remote-work" --topics-dir "$env:USERPROFILE\Documents\Adversarial Wiki\topics"
```

or set `ADVERSARIAL_WIKI_TOPICS_DIR` to that folder. If Windows keeps your Documents folder in OneDrive, use
that path instead. Only one compile of a topic can run at a time: while either one holds the topic's
`.compile.lock`, a compile of the same topic started in the other fails at once with a "topic busy"
message. The CLI keeps its own key in `.env`; the app keeps its own in Settings.

### Known limits

- **Windows x64 only** in version 1. There is no macOS or Linux build; on other systems the app runs only
  from source, for development (see [`desktop/README.md`](desktop/README.md)).
- **Unsigned:** expect the warnings above on every new version; there is no auto-update, so install new
  versions yourself.
- **Source truncation:** the compiler sends the model only the first 12,000 characters of a side's
  combined sources, in the app and the CLI alike. Sources past that point are ignored; the Sources and
  building screen says when a side is over the limit. Several short, focused sources work better than one long
  one.
- **Web search is fragile:** auto mode searches with DuckDuckGo through the unofficial `ddgs` library,
  without an API key. It is rate limited and can break when the site changes. A failed query is skipped
  with a warning. A side whose search finds nothing, or none of whose pages can be fetched, is not rebuilt
  and keeps its previous wiki; when neither side compiles, the compile fails with a message saying so. Wait
  and retry, or use a manual topic.
- **Untrusted content:** wikis and debates are model output written from web pages, and a page can
  contain instructions aimed at the model (prompt injection). The app renders that text so it cannot run
  code, load anything or open links without your confirmation, but nothing stops injected text from
  changing what a wiki or debate says. Treat it as claims to check, not facts.
- **API key at rest:** protected by DPAPI for your Windows user only, as described above.
- Debate arguments appear when each model call finishes; they are not streamed word by word.

---

## Installation

**Requirements:** Python 3.11+

```bash
git clone https://github.com/shivamshinde123/adversarial-llm-wiki.git
cd adversarial-llm-wiki
pip install -e .
```

**API keys** — copy `.env.example` to `.env` and fill in your [OpenRouter](https://openrouter.ai/keys) key:

```env
OPENROUTER_API_KEY=sk-or-v1-...
```

**Optional settings** (environment variables, also read from `.env`):

| Variable | Default | Purpose |
|---|---|---|
| `ADVERSARIAL_WIKI_MODEL` | `anthropic/claude-opus-4.6` | OpenRouter model ID used for every LLM call |
| `ADVERSARIAL_WIKI_TOPICS_DIR` | `./topics` | Folder that holds all topics (the `--topics-dir` flag overrides it) |

### Model provider: OpenRouter

Every model call goes to [OpenRouter](https://openrouter.ai), which serves models from many providers
behind one API. OpenRouter is the only provider.

- **Key:** create one at <https://openrouter.ai/keys> (it starts with `sk-or-v1-`), and give it a credit
  limit there if you want a hard cap on spending. The command line reads it from `OPENROUTER_API_KEY`;
  the desktop app asks for it in Settings.
- **Default model:** `anthropic/claude-opus-4.6`, which is Claude Opus 4.6 as listed in
  [OpenRouter's model catalog](https://openrouter.ai/anthropic/claude-opus-4.6): the same model this
  project used before it moved to OpenRouter, so answers keep the same quality. It is one of the more
  expensive models, and each compile and debate makes several long calls, so a run costs noticeably more
  than with a small model. OpenRouter lists its current prices on the model's page.
- **Changing the model:** set `ADVERSARIAL_WIKI_MODEL` (command line, or `.env`), or enter a model id in
  the desktop app's **Settings → Model**. Use the id exactly as OpenRouter's catalog shows it, in the form
  `author/model`, for example `anthropic/claude-sonnet-4.6`. A cheaper model lowers the cost; a smaller
  one may write weaker wikis and debates.
- **Migrating from the Anthropic version:** Anthropic keys (`sk-ant-...`) no longer work and are refused
  before any request is made, and `ANTHROPIC_API_KEY` is no longer read. Create an OpenRouter key and set
  `OPENROUTER_API_KEY` instead. A model setting such as `claude-opus-4-6` must become an OpenRouter id
  such as `anthropic/claude-opus-4.6`.

---

## Quick start

### Manual mode

Drop your source files (`.md`, `.txt`, or `.url`) into the topic's raw folders, then compile:

```bash
# 1. Compile wikis from your own sources
adversarial-wiki compile --topic "remote-work" --manual
#   → put pro sources in:  topics/remote-work/raw/pro/
#   → put con sources in:  topics/remote-work/raw/con/

# 2. Ask a question
adversarial-wiki debate --topic "remote-work" --question "Should our team go fully remote?"

# 3. Check wiki health
adversarial-wiki lint --topic "remote-work"
```

### Auto mode

Let the tool research the web itself:

```bash
# Basic — tool picks its own stance descriptions
adversarial-wiki compile --topic "remote-work" --auto

# Custom stances
adversarial-wiki compile --topic "remote-work" --auto --pro "remote work boosts individual productivity and well-being" --con "remote work weakens team cohesion and company culture"

# Ask a question
adversarial-wiki debate --topic "remote-work" --question "Should our team go fully remote?"

# Check wiki health
adversarial-wiki lint --topic "remote-work"
```

---

## Example walkthrough

**Topic:** Should our team work remotely or onsite?

### Step 1 — Compile

```bash
adversarial-wiki compile --topic "remote-work" --auto --pro "remote work boosts productivity and employee well-being" --con "onsite work strengthens collaboration and company culture"
```

```
[pro] Generating search queries...
[pro] Searching: remote work productivity research, remote work employee wellbeing studies...
[pro] Fetching 8 sources...
[pro] Compiling wiki from 8 source(s)...
[con] Generating search queries...
[con] Searching: onsite work collaboration benefits, office culture productivity...
[con] Fetching 7 sources...
[con] Compiling wiki from 7 source(s)...
Done.
```

This creates two wikis under `topics/remote-work/wiki/` — one arguing for remote, one arguing for onsite — each as a set of linked concept pages.

### Step 2 — Debate

```bash
adversarial-wiki debate --topic "remote-work" \
  --question "Should our engineering team go fully remote?"
```

```
  Identifying relevant articles...
  Loaded 4 pro article(s), 3 con article(s).
  [Call 1/3] Pro side arguing...
  [Call 2/3] Con side arguing...
  [Call 3/3] Surfacing hidden assumptions...

============================================================
QUESTION: Should our engineering team go fully remote?

------------------------------------------------------------
WIKI A ARGUES
------------------------------------------------------------
Remote work consistently delivers higher individual output for deep-focus
engineering tasks. According to [[async-communication]], engineers working
remotely report 40% fewer interruptions and longer unbroken focus blocks.
[[productivity-research]] documents that remote engineers ship more features
per sprint when given autonomy over their environment...

------------------------------------------------------------
WIKI B ARGUES
------------------------------------------------------------
The strongest engineering work happens through informal, unplanned
collaboration — the hallway conversation, the whiteboard session, the
overheard problem. [[knowledge-transfer]] shows that onboarding time for
new engineers doubles in fully remote teams because tacit knowledge stops
flowing. [[team-cohesion]] links in-person time to psychological safety...

------------------------------------------------------------
HIDDEN ASSUMPTIONS & CLARIFYING QUESTIONS
------------------------------------------------------------
### Wiki A assumes:
The bottleneck for your team is individual focus and autonomy. It treats
engineering as primarily a solo activity interrupted by meetings, and
assumes your team already has strong communication habits that translate
to async channels.

### Wiki B assumes:
Your team's value comes primarily from emergent collaboration rather than
individual output. It assumes your engineers are early in their careers
or that your product is in a phase requiring high coordination, where
tacit knowledge transfer outweighs focus time.

## Before You Decide, Answer These
1. What is the current tenure mix on your team — mostly senior engineers
   who know the codebase, or a mix with several people still onboarding?
2. Is your product in a mature maintenance phase (where individual output
   dominates) or active feature exploration (where daily coordination matters)?
3. Have you measured whether your team's current bottleneck is interruptions
   and focus time, or alignment and shared understanding?
```

### Step 3 — Answer the clarifying questions

```
Answer the clarifying questions above, or type 'stop' to finish.

Your answers (press Enter or type 'stop' to finish)
> Mostly senior engineers, 3+ years on the codebase. We're in maintenance
  mode shipping incremental features. Our main complaint is too many meetings.

  [Round 2] Generating follow-up questions...

### New Questions Based On Your Answers
1. Do your senior engineers already have strong relationships with each
   other built from prior in-person time, or are some of them relatively
   new to the team despite being senior?
2. When you say "too many meetings" — are those meetings generating useful
   output, or are they coordination overhead that could be replaced by
   async documentation?
3. Is your leadership team also remote-capable, or would engineers go remote
   while managers remain onsite — and if so, how would that affect visibility
   and promotion dynamics?
```

The full history is saved to `topics/remote-work/debates/should-our-engineering-team-go-fully-remote/output.md`.

---

## Commands

### `compile`

Builds two wikis — `wiki/pro/` and `wiki/con/` — for a topic.

| Flag | Description |
|---|---|
| `--topic` | Topic name, used as the folder name (required) |
| `--manual` | Read sources from `raw/pro/` and `raw/con/` |
| `--auto` | Autonomously search the web and compile |
| `--pro` | Custom pro stance description (auto mode only) |
| `--con` | Custom con stance description (auto mode only) |
| `--topics-dir` | Folder that holds all topics (default: `$ADVERSARIAL_WIKI_TOPICS_DIR`, else `./topics`); also accepted by `debate` and `lint` |

Topic names must be a single folder name that also works on Windows: no path separators, none of `: * ? " < > |`, no trailing dot, and not a reserved device name such as `CON`, `NUL`, `COM1` or `LPT1` (with or without an extension).

In **manual mode**, supported source formats are `.md`, `.txt`, and `.url` (one URL per line — fetched via trafilatura).

In **auto mode**, the tool generates search queries via LLM, searches via DuckDuckGo (no API key needed), fetches full page content via trafilatura, and compiles directly. No raw files are saved.

Compiles are **all-or-nothing per side**. Each side is built in `wiki/<side>.staging/` and replaces `wiki/<side>/` only when every step has succeeded, so a failed or interrupted compile leaves the previous wiki as it was, and a recompile no longer leaves pages from earlier runs behind. If Windows reports that a file in the wiki is in use (an editor such as Obsidian, a file browser or a virus scanner), the swap is retried for a few seconds; if it still fails, the old wiki is kept, the new build stays in `wiki/<side>.staging/`, and the error says what to close.

Only one compile of a topic can run at a time, whether it comes from the CLI or the desktop app. A second one stops at once with a message naming the process that holds `topics/<topic>/.compile.lock`. The lock is released automatically when that process exits, even if it crashed; if a compile is genuinely stuck, stop it, or delete the lock file as the message says.

### `debate`

Asks a question against the compiled wikis and runs the full debate pipeline.

```bash
adversarial-wiki debate --topic "remote-work" --question "Is remote work better for deep focus?"
```

The pipeline makes **5 LLM calls** per debate:

| Call | What it does |
|---|---|
| 1 | Reads pro `index.md`, identifies relevant articles |
| 2 | Reads con `index.md`, identifies relevant articles |
| 3 | Pro side argues its strongest case, citing wiki articles |
| 4 | Con side argues its strongest case, citing wiki articles |
| 5 | Surfaces the hidden assumption each side makes; generates 3 clarifying questions |

After the debate is printed, an **interactive loop** begins. You answer the clarifying questions; the LLM generates 3 new, deeper questions grounded in your answers and the wiki. Type `stop` or press Enter to exit. Every round is appended to `output.md` — nothing is overwritten.

Output is saved to `topics/[topic]/debates/[question-slug]/output.md`. Asking the same question again starts a new debate in `[question-slug]-2/` (then `-3`, and so on), so an earlier debate is never overwritten.

Next to each `output.md`, a `state.json` records the arguments, the wiki articles they were built from and every answered round, so a debate can be resumed later, for example by the desktop app after a restart. Debates saved before `state.json` existed keep working as files but cannot be resumed.

### `lint`

Runs integrity checks on the compiled wikis and exits with code `1` if any issues are found (useful in CI).

```bash
adversarial-wiki lint --topic "remote-work"
```

Checks per side:

| Check | Modes |
|---|---|
| `wiki/pro/` and `wiki/con/` exist and are non-empty | both |
| `index.md` present | both |
| Every concept page referenced in `index.md` (no orphans) | both |
| All `[[wiki-links]]` resolve to existing pages | both |
| `sources.json` valid; all `used_in` entries point to real files | auto only |
| All article frontmatter has `mode` and `compiled` fields | auto only |

### `serve`

Runs the helper process the desktop app talks to. It reads newline-delimited JSON requests on stdin and writes responses and progress events on stdout. It opens no network port. You do not run it yourself; the desktop app starts it.

```bash
adversarial-wiki serve --stdio      # same as: python -m adversarial_wiki.server
```

The helper takes the API key only from the app's `configure` message and ignores `OPENROUTER_API_KEY` and `.env`. The full protocol is in [`docs/sidecar-protocol.md`](docs/sidecar-protocol.md).

---

## Output format

`debates/[question-slug]/output.md`:

```markdown
# Question

Should our team go fully remote?

*Generated: 2026-04-08*

---

## Wiki A Argues

[Strongest pro argument with [[article-name]] citations]

---

## Wiki B Argues

[Strongest con argument with [[article-name]] citations]

---

## Hidden Assumptions

### Wiki A assumes:
[Core assumption the pro side makes that con never challenges]

### Wiki B assumes:
[Core assumption the con side makes that pro never challenges]

## Before You Decide, Answer These
1. [Clarifying question]
2. [Clarifying question]
3. [Clarifying question]

---

## Round 2

### Your Answers

[Your typed answers]

### New Questions Based On Your Answers
1. [Deeper question]
2. [Deeper question]
3. [Deeper question]

---

## Sources

### Wiki A (Pro)
- [[article-name]]

### Wiki B (Con)
- [[article-name]]
```

---

## Folder structure

All folders are created automatically — you never create them manually.

**Manual mode:**
```
topics/[topic-name]/
  raw/
    pro/          ← drop your source files here
    con/          ← drop your source files here
  wiki/
    pro/
      index.md
      [concept].md
      log.md
    con/
      index.md
      [concept].md
      log.md
  debates/
    [question-slug]/      ← -2, -3, ... when a question is asked again
      output.md
      state.json          ← lets the debate be resumed
  .compile.lock           ← held while a compile runs (empty otherwise)
```

**Auto mode** (no `raw/` folder):
```
topics/[topic-name]/
  wiki/
    pro/
      sources.json
      index.md
      [concept].md
      log.md
    con/
      sources.json
      index.md
      [concept].md
      log.md
  debates/
    [question-slug]/      ← -2, -3, ... when a question is asked again
      output.md
      state.json          ← lets the debate be resumed
  .compile.lock           ← held while a compile runs (empty otherwise)
```

Each wiki folder opens as a navigable graph in [Obsidian](https://obsidian.md) — all concept pages use `[[wiki-links]]` syntax with YAML frontmatter aliases.

---

## How the wiki compiler works

The compiler runs a multi-step LLM pipeline over your source content:

1. **Concept extraction** — identifies the major ideas across all sources
2. **Article writing** — writes one Markdown article per concept, citing sources with `[[wiki-links]]`
3. **Index generation** — writes `index.md` with a 2-3 sentence summary per article
4. **Log entry** — records what was compiled and when in `log.md`
5. **Contradiction flagging** — notes where sources within the same side disagree

In auto mode, each article's YAML frontmatter lists the URLs that contributed to it. A central `sources.json` per side tracks all sources with `used_in` cross-references.

The debate engine never loads all wiki files at once — it always reads `index.md` first, asks the LLM to identify relevant articles, then loads only those.

---

## Running tests

```bash
pytest
```

The tests mock every model and network call, so they need no API key and cost nothing.

To run a single stage:

```bash
pytest tests/test_stage2.py
```

---

## Contributing

1. Open an issue describing what you want to change and why.
2. Fork the repository and create a branch from `master`.
3. Make your changes and ensure `pytest` passes.
4. Open a pull request against `master`, referencing the issue with `Ref #N`.

---

## License

MIT — see [LICENSE](LICENSE).

---

## Dependencies

| Package | Purpose |
|---|---|
| `click` | CLI framework |
| `python-dotenv` | `.env` file loading |
| `trafilatura` | URL-to-text extraction |
| `ddgs` | Web search via DuckDuckGo (auto mode, no API key needed) |

Model calls go to OpenRouter through Python's standard library (`urllib`); no provider SDK is installed.
