# Adversarial Wiki desktop

The Windows desktop shell for Adversarial Wiki, built with Electron 45, TypeScript and esbuild, and packaged
with electron-builder as an unsigned, per-user x64 NSIS installer. The app ships its own Python runtime and
runs the core library as a helper process, so users need no installed Python. The command-line tool in the
repository root is unchanged and does not need this package.

Security decisions and the Electron checklist status are in [SECURITY.md](SECURITY.md).

## Develop

Requires Node 24 (see `.nvmrc`).

```bash
cd desktop
npm ci
npm run check        # typecheck, node --test, build
npm start            # build and run the app
```

## Bundled Python

The packaged app runs the Python core from `resources/python/`: the official Windows embeddable CPython
3.12 x64 runtime plus the dependencies locked in `uv.lock`. Build it before packaging (needs
[uv](https://docs.astral.sh/uv/); it works on any OS, but the result only runs on Windows):

```bash
npm run bundle:python   # download, verify and assemble resources/python (gitignored)
npm run verify:python   # check resources/python against uv.lock
```

The build fails unless the installed packages match `uv.lock` exactly. `resources/python/bundle-manifest.json`
records the runtime, the packages, the file count and the size.

In development on other systems, point the app at a virtualenv that has the package installed, for
example after `uv sync` in the repository root:

```bash
ADVERSARIAL_WIKI_DEV_PYTHON="$PWD/../.venv/bin/python" npm start
```

The main process starts the helper at launch, restarts it with backoff if it crashes, and stops it on quit.
See [SECURITY.md](SECURITY.md#bundled-python-helper) for how it is isolated and how the API key reaches it.

## Settings and first run

On first launch the app asks where topics live: the default `Documents\Adversarial Wiki` (created with a
`topics` folder inside), or any folder the owner picks. Picking a folder named `topics`, such as the
`topics` folder of a command-line checkout, opens it as it is; any other folder gets a `topics` folder
inside. Then it offers to take the OpenRouter API key, which can be skipped: browsing works without one.

Settings can set, replace, remove and test the key, change the workspace (the running helper is re-pointed
without a restart), override the model (an OpenRouter model id; default `anthropic/claude-opus-4.6`), show the version and open the log
folder. The key is encrypted with Electron's `safeStorage` and never returned to the page; see
[SECURITY.md](SECURITY.md#api-key-storage). Non-secret settings are in `<userData>/settings.json` and the
main-process log is `<logs>/main.log`.

All model calls go through OpenRouter, the only provider; create a key at <https://openrouter.ai/keys>.
Anthropic keys no longer work: a key saved by an earlier version (an Anthropic key) is deleted at the
first start after the update, never sent anywhere, and Settings asks for an OpenRouter key. Typing an
Anthropic key is refused with a plain message.

## Topic library and wiki browser

The home screen lists every topic in the workspace's `topics` folder, including topics the command-line
tool created (no migration). Each row shows the topic's mode (Manual, Auto, or New when it was never
compiled), the date it was last compiled, and a dot for the offline wiki check (`lint`): green when both
sides pass, red with the issue count otherwise, hollow while checking or when the check could not run.
**+ New topic** creates the topic's folders; the name is checked as you type with the same rules and
messages as the command line, including the names Windows reserves (`CON`, `NUL`, `COM1`, ...).

A topic opens on **Both sides**: the latest debate's question as the heading, then the two wikis as two
tinted halves, Side A (for) on the left and Side B (against) on the right. Each half shows the side's
stance, its claims in the order of its `index.md` (with the number of sources in auto topics), a card with
the assumption that side makes without saying so and the argument sentence that relies on it, and how many
sources the side was built from and when. **Give A more room** or **Give B more room** widens one half;
**Show both evenly** puts them back. A claim or a `[[wiki-link]]` opens the full claim in place, and **Back**
returns. Below the halves are the debate's questions and one box: while the latest debate can take another
round, what you type is saved as your answer for that round and both sides come back with sharper
questions; otherwise it starts a new debate with what you typed as the question. It is not a free-form chat,
because the debate engine does not have one. A topic that is not built yet, or has one side missing, offers
**Add sources and build**, which opens the Sources and Compile tab; so does **Rebuild** in the header. There
is no export: neither the app nor the command line has one.

The **Wiki** tab shows the Pro and Con wikis side by side (the default) or as tabs; the choice is
remembered. Each side opens at `index.md`; `[[wiki-links]]` open the linked page in the app, and the
**Index** button goes back. An auto-mode article lists its frontmatter sources as links, and
`log.md` is in a collapsible **Compilation log** panel. Web links open in the browser only after you
confirm the exact URL; any other kind of link is shown as plain text. Browsing needs no network and no
API key. Wiki text is model output over web pages, so it is sanitized before it is shown; see
[SECURITY.md](SECURITY.md#rendering-untrusted-wiki-text).

## Sources and compile

The **Sources and Compile** tab of a topic compiles its two wikis, as `adversarial-wiki compile` does, and
writes the same files.

- **Manual topics:** drop `.md`, `.txt` or `.url` files on the Pro or Con zone, or use **Choose files…**.
  Each is copied into the topic's `raw/pro` or `raw/con` folder (the original is not changed) and listed
  with its size and a **Remove** button. Folders, links and shortcuts, other file types, files over 8 MiB
  and files that are not UTF-8 text are refused, each with a reason. A `.url` file lists one web address
  per line; those pages are downloaded when you compile.
- **Auto topics:** optional Pro and Con stance fields describe what each side should argue; the app
  searches the web for each side. A topic that was never compiled lets you choose either mode.
- **Compile** shows each step as it happens, a progress bar per side and **Cancel**. Cancel stops at the
  next step; a side whose new wiki was not finished keeps its previous wiki exactly as it was, and the
  message says which side, if any, was already rebuilt. Other topics can be opened meanwhile.
- **Errors** are shown as plain sentences: no key, a rejected key (401), OpenRouter's rate limit (429), no
  connection, a web search that found nothing (the free search service is rate limited; wait and retry, or
  use a manual topic), a topic already compiling (here or from the command line), and cancelled.
- Compile is off, with the reason shown, when the computer is offline or no API key is set. Adding and
  removing sources works offline.
- The compiler reads only the first 12,000 characters of a side's combined sources. The tab says so when
  a side's files add up to more; the behaviour is the same as the command line's.

## Debates

The **Debates** tab of a topic runs `adversarial-wiki debate` from the app and writes the same files: a
`debates/<question-slug>/output.md` in the CLI's format, plus the `state.json` beside it that makes the
debate resumable.

- **Ask** a question (up to 4,000 characters). The tab shows each step as it happens: retrieving the
  relevant articles, Wiki A (Pro) arguing, Wiki B (Con) arguing, and surfacing the hidden assumptions.
- **The result** is three panels, Wiki A, Wiki B and Hidden assumptions, plus the three clarifying
  questions. Citations such as `[[productivity-gains]]` open that article in the Wiki tab.
- **Answer** the questions to add a round; each round appends to `output.md` under `## Round N` and brings
  three new questions. A debate takes at most 10 rounds, as on the command line.
- **Stop** stops a running step; nothing is saved for that step, and `output.md` and `state.json` stay as
  they were. When no step is running, Stop (or typing `stop` or `exit` as the answer) ends the debate as the
  command line's loop does. A stopped debate stays saved.
- **Past debates** lists the topic's debates, newest first. Opening one shows it again, and a debate with
  rounds left carries on from its last round, also after the app was closed and reopened, and also when it
  was started from the command line. A debate saved by an older version without `state.json` is shown read
  only from its `output.md`.
- **Asking the same question again** starts a new debate in `<question-slug>-2` (then `-3`, ...); the
  earlier debate is never overwritten.
- Debating is off, with the reason shown, until both wikis are compiled, and when the computer is offline
  or no API key is set. Past debates can be read offline. Errors are shown as plain sentences (rejected key,
  rate limit, no connection, topic busy).
- The arguments appear when each model call ends; they are not streamed word by word in this version.

Debate text is model output over web pages and is rendered through the same sanitizer as wiki pages; see
[SECURITY.md](SECURITY.md#debates).

## Health

The **Health** tab of a topic runs the same offline checks as `adversarial-wiki lint --topic <topic>` and
shows the result per side: passed, or failed with the number of issues, and each issue in the command
line's words and order (a missing or empty wiki, a missing `index.md`, a page `index.md` does not mention,
a broken `[[wiki-link]]`, and in auto topics a `sources.json` problem or an article without its
frontmatter). An issue about a page that exists has an **Open** button that shows that page in the Wiki
tab, on its side; issues about a folder, a missing file or `sources.json` have none.

The check runs when the tab is opened, when another topic is opened while the tab is shown, and on
**Check again**. It makes no model or network call, so it works offline and with no API key set (the
command line's `lint` needs no key either, as `.env.example` says). The sidebar dot
follows the latest result. Issue text quotes wiki content and is shown as plain text only; see
[SECURITY.md](SECURITY.md#health).

## Package

```bash
npm run package:dir  # unpacked app in release/ (fuses applied; run bundle:python first)
npm run verify:fuses # read the fuses back from the packaged executable
npm run package:win  # Windows x64 NSIS installer, unsigned, not published
```

Set `CSC_IDENTITY_AUTO_DISCOVERY=false` so electron-builder never looks for a signing certificate.

### Installer CI

The [Windows installer workflow](../.github/workflows/windows-installer.yml) runs on every pull request to
`master` and every push to it, on `windows-2025`. It builds the Python bundle, then the app, then the unsigned
per-user NSIS installer, and checks that the installer is unsigned and that no update metadata was produced.
`scripts/write-build-info.mjs` then writes `release/SHA256SUMS` and `release/build-info.json` (commit SHA,
app, Node, npm, uv, Electron, electron-builder and bundled Python versions, lockfile hashes, runner image).

`scripts/windows-installer-smoke.ps1` then creates a temporary account in the Users group and runs each phase
of `scripts/windows-installer-smoke-phase.ps1` as that account, at medium integrity with no administrator
rights:

| Phase | What it checks |
|---|---|
| install | Silent install (`/S`) into `%LOCALAPPDATA%\Programs`, a per-user uninstall entry, the Start Menu shortcut, the `asInvoker` manifest and the bundled `python.exe`; no Program Files folder and no machine-wide uninstall entry |
| launch | The installed app runs the runtime security self-check (`--self-check-output`) and quits, leaving no process behind |
| helper | The installed app runs the helper smoke test in fake mode (`--helper-smoke-output`) with no Python on `PATH`: handshake, compile, debate, lint, cancel, crash and restart, all with no model or network call |
| uninstall | Silent uninstall (`/currentuser /S`); the program files, uninstall entry, shortcut and app processes are gone. The settings folder in `%APPDATA%` is kept on purpose (`deleteAppDataOnUninstall` is false) |

The installer, `SHA256SUMS` and `build-info.json` are uploaded as the workflow artifact
`adversarial-wiki-<version>-<commit>-win-x64-unsigned`, kept for 14 days. The job summary shows the installer's
SHA-256 and the artifact zip digest. Nothing is signed or published to Releases, and there is no auto-update.
Smoke-test results are uploaded separately as `installer-smoke-<run id>`.

Before running a downloaded installer, check it against `SHA256SUMS`:

```powershell
Get-FileHash -Algorithm SHA256 .\adversarial-wiki-*-win-x64-setup.exe
```

Because the installer is unsigned, expect the browser's "not commonly downloaded" warning and SmartScreen's
"Windows protected your PC" (choose **More info**, then **Run anyway**). Defender heuristics may flag files in the
bundled Python runtime, and Windows 11 Smart App Control, when on, can block the app with no way to click through.

## Layout

| Path | Contents |
|---|---|
| `src/main/` | Main process: window, `app://wiki` protocol, navigation and permission lock-down, IPC handlers, external-link confirmation, Python helper lifecycle, settings and encrypted key storage, topic library service, source copying and compile jobs (`compile-service.ts`), debate jobs and history (`debate-service.ts`), log file, CI self-check and helper smoke test |
| `src/preload/` | Sandboxed preload that exposes `window.wiki` |
| `src/shared/` | IPC, settings, topic, compile and debate contracts and validators shared by main, preload and renderer |
| `src/renderer/` | Page, styles and renderer scripts (no Node access): `library.ts` (topic list, New topic dialog, Wiki tab), `split-view.ts` and `split-data.ts` (Both sides tab), `design-tokens.ts` (colors and contrast checks), `compile-screen.ts` (Sources and Compile tab), `debate-screen.ts` (Debates tab), `health-screen.ts` (Health tab), `wiki-markdown.ts` (markdown-it + DOMPurify rendering and link routing) |
| `test/` | `node --test` suites; `test/fixtures/cli-topics/` holds topics laid out as the CLI writes them, including a hostile article (the Con side is stored as `con-side/`, since Git for Windows cannot check out a `con` folder, and tests copy it to the real layout) |
| `scripts/` | esbuild bundling, fuse verification, the Python bundle build (`build_python_bundle.py`), installer build info and `SHA256SUMS` (`write-build-info.mjs`) and the installer smoke test (`windows-installer-smoke*.ps1`) |
| `resources/python/` | Bundled Python runtime, generated by `npm run bundle:python` (not committed) |
