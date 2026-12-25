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

## Screens

Every screen uses the same look: white pages, large black type, pill-shaped buttons and inputs, black
pills for the main action, and, wherever both sides appear, Side A on its grey tint (#F2F3F5) and Side B on
its warm tint (#E3DAD0). The halves stack on narrow windows, focus is always shown with a blue ring, and
nothing moves when the system asks for reduced motion. Labels use plain words: the app says *build* for
`compile`, *Check for issues* for `lint`, *Side A* and *Side B* for pro and con, and never shows a command
or a file name as a label.

There are no tabs or sidebar. The header has **All topics** (when a topic is open), **Rebuild** (when it
can be rebuilt) and **Settings**. Every feature is at most two clicks from a topic:

| Screen | How to get there |
|---|---|
| Start and your topics | App start; **All topics** in the header |
| Both sides (the topic's first screen) | A topic in the list; **Back to both sides** on any topic screen |
| Both wikis | **Read both wikis**; a claim link, citation or **Go to page** opens the page there |
| Sources and building | **Sources and building**; **Rebuild** in the header; **Add sources and build** on an unbuilt topic |
| Past debates | **Past debates** |
| Check for issues | **Check for issues** |
| Settings | **Settings** in the header; **Add a key in Settings** wherever a missing key blocks something |

When a screen opens, keyboard focus moves to its title; going back to both sides puts focus on the button
that opened the screen.

## Settings and first run

On first launch the app shows a **Welcome** screen that asks where topics live: the default
`Documents\Adversarial Wiki` (created with a `topics` folder inside), or any folder the owner picks.
Picking a folder named `topics`, such as the `topics` folder of a command-line checkout, opens it as it
is; any other folder gets a `topics` folder inside. Then it offers to take the OpenRouter API key, which
can be skipped: reading wikis, past debates and the issue check work without one.

**Settings** is a full screen with four groups: *Your OpenRouter key* (save, replace, test or remove it),
*Where your topics live* (the running helper is re-pointed without a restart), *Model* (an OpenRouter
model id; default `anthropic/claude-opus-4.6`) and *About* (version and **Open logs**). **Back** returns
to where you were. The key is encrypted with Electron's `safeStorage` and never returned to the page; see
[SECURITY.md](SECURITY.md#api-key-storage). Non-secret settings are in `<userData>/settings.json` and the
main-process log is `<logs>/main.log`.

All model calls go through OpenRouter, the only provider; create a key at <https://openrouter.ai/keys>.
Anthropic keys no longer work: a key saved by an earlier version (an Anthropic key) is deleted at the
first start after the update, never sent anywhere, and Settings asks for an OpenRouter key. Typing an
Anthropic key is refused with a plain message.

## Start screen and your topics

The home screen asks **What are you deciding?** Type the decision's name, choose where the arguments come
from (**Search the web for me** or **I'll add my own files**) and, for web research, optionally describe
what Side A and Side B argue. The name is checked as you type with the same rules and messages as the
command line, including the names Windows reserves (`CON`, `NUL`, `COM1`, ...).

- **Start research** (web) creates the topic and, when a key is set and the computer is online, starts
  building both sides right away on the Sources and building screen. Without a key the topic is still
  created, and the screen says why it cannot build yet, with **Add a key in Settings**.
- **Create and add files** (own files) creates the topic and opens Sources and building, where you add
  each side's files.

Below, **Your topics** lists every topic in the workspace's `topics` folder, most recently built first,
including topics the command-line tool created. Each row says in plain words where its arguments come
from (*From the web* or *From your files*), when it was built (or *Not built yet*, *Building now*), the
result of the offline issue check (*No issues found*, *2 issues to check*) and how many debates it has.
**Refresh** reads the folder again.

## Both sides and both wikis

A topic opens on **Both sides**: the latest debate's question as the heading, then the two wikis as two
tinted halves, Side A (for) on the left and Side B (against) on the right. Each half shows the side's
stance, its claims in the order of its `index.md` (with the number of sources in auto topics), a card with
the assumption that side makes without saying so and the argument sentence that relies on it, and how many
sources the side was built from and when. **Give A more room** or **Give B more room** widens one half;
**Show both evenly** puts them back. **Hide sources** on a half hides that side's claims and card and leaves
its header, stance and source count; **Show sources** brings them back. Each side has its own toggle, and a
topic always opens with both showing. With both hidden, the view is the question, the two side headers and
the answer box. While you scroll, each side's label row (its name, **Hide sources** and the room toggle)
stays at the top of the window and the answer box stays at the bottom; the stance, claims and questions
scroll. Below 860 pixels wide the halves stack, and each label row stays at the top while its half is on
screen. Moving focus with Tab, or back from a claim with **Back**, scrolls the focused item clear of both. A claim or a `[[wiki-link]]` opens the full claim in place, and **Back**
returns. Below the halves are the debate's questions and one box: while the latest debate can take another
round, what you type is saved as your answer for that round and both sides come back with sharper
questions; otherwise it starts a new debate with what you typed as the question. It is not a free-form chat,
because the debate engine does not have one. A topic that is not built yet, or has one side missing, offers
**Add sources and build**. There is no export: neither the app nor the command line has one.

**Read both wikis** shows the full Side A and Side B wikis on their tints, side by side (the default) or
one at a time; the choice is remembered. Each side opens at `index.md`; `[[wiki-links]]` open the linked
page in the app, and the **Index** button goes back. A web-research article lists its sources as links,
and `log.md` is in a collapsible **Build history** panel. Web links open in the browser only after you
confirm the exact URL; any other kind of link is shown as plain text. Reading needs no network and no API
key. Wiki text is model output over web pages, so it is sanitized before it is shown; see
[SECURITY.md](SECURITY.md#rendering-untrusted-wiki-text).

## Sources and building

The **Sources and building** screen builds a topic's two wikis, as `adversarial-wiki compile` does, and
writes the same files.

- **Topics built from your files:** drop `.md`, `.txt` or `.url` files on Side A's or Side B's half, or use
  **Choose files…**. Each is copied into the topic's `raw/pro` or `raw/con` folder (the original is not
  changed) and listed with its size and a **Remove** button. Folders, links and shortcuts, other file
  types, files over 8 MiB and files that are not UTF-8 text are refused, each with a reason. A `.url` file
  lists one web address per line; those pages are downloaded when you build.
- **Topics researched on the web:** optional fields describe what each side should argue; the app
  searches the web for each side. A topic that was never built lets you choose either way.
- **Build both sides** (or **Rebuild both sides**) shows one half per side with its own progress bar and
  current step, **Show every step** for the full list, and **Cancel**. Cancel stops at the next step; a side
  whose new wiki was not finished keeps its previous wiki exactly as it was, and the message says which
  side, if any, was already rebuilt. Other topics can be opened meanwhile.
- **Errors** are shown as plain sentences: no key, a rejected key (401), OpenRouter's rate limit (429), no
  connection, a web search that found nothing (the free search service is rate limited; wait and retry, or
  use your own files), a topic already building (here or from the command line), and cancelled.
- Building is off, with the reason shown, when the computer is offline or no API key is set (then with
  **Add a key in Settings**). Adding and removing files works offline.
- The builder reads only the first 12,000 characters of a side's combined sources. The screen says so when
  a side's files add up to more; the behaviour is the same as the command line's.

## Past debates

The **Past debates** screen runs `adversarial-wiki debate` from the app and writes the same files: a
`debates/<question-slug>/output.md` in the CLI's format, plus the `state.json` beside it that makes the
debate resumable.

- **Ask both sides a question** (up to 4,000 characters). The screen shows each step as it happens: finding
  the relevant pages, Side A making its case, Side B making its case, and finding what each side takes for
  granted.
- **The result** is Side A's and Side B's arguments on their tints, *What each side takes for granted*, and
  three questions for you. Citations such as `[[productivity-gains]]` open that page in Both wikis.
- **Send answer** adds a round; each round appends to `output.md` under `## Round N` and brings three new
  questions. A debate takes at most 10 rounds, as on the command line.
- **Stop** stops a running step; nothing is saved for that step, and `output.md` and `state.json` stay as
  they were. When no step is running, Stop (or typing `stop` or `exit` as the answer) ends the debate as the
  command line's loop does. A stopped debate stays saved.
- **Your debates** lists the topic's debates, newest first. Opening one shows it again, and a debate with
  rounds left carries on from its last round, also after the app was closed and reopened, and also when it
  was started from the command line. A debate saved by an older version without `state.json` is shown read
  only. **Ask a new question** clears the screen for a new one.
- **Asking the same question again** starts a new debate in `<question-slug>-2` (then `-3`, ...); the
  earlier debate is never overwritten.
- Debating is off, with the reason shown, until both wikis are built, and when the computer is offline
  or no API key is set. Past debates can be read offline. Errors are shown as plain sentences (rejected key,
  rate limit, no connection, topic busy).
- The arguments appear when each model call ends; they are not streamed word by word in this version.

Debate text is model output over web pages and is rendered through the same sanitizer as wiki pages; see
[SECURITY.md](SECURITY.md#debates).

## Check for issues

The **Check for issues** screen runs the same offline checks as `adversarial-wiki lint --topic <topic>` and
shows the result on each side's half: *No issues found*, or the number of issues and each issue in the
command line's words and order (a missing or empty wiki, a missing `index.md`, a page `index.md` does not
mention, a broken `[[wiki-link]]`, and in web-research topics a `sources.json` problem or an article without
its frontmatter). An issue about a page that exists has a **Go to page** button that opens that page in Both
wikis, on its side; issues about a folder, a missing file or `sources.json` have none.

The check runs when the screen is opened, when another topic is opened while the screen is shown, and on
**Check again**. It makes no model or network call, so it works offline and with no API key set (the
command line's `lint` needs no key either, as `.env.example` says). The topic's line in Your topics
follows the latest result. Issue text quotes wiki content and is shown as plain text only; see
[SECURITY.md](SECURITY.md#health).

## Your data

The new screens change only the page. Topic folders, wiki pages, sources, `sources.json`, debates
(`output.md`, `state.json`), settings and the stored key keep their formats, so **no data migration is
needed**: a workspace made by an earlier version or by the command line opens as it is, and the command
line can keep using it.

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
SHA-256 and the artifact zip digest. Smoke-test results are uploaded separately as `installer-smoke-<run id>`.

The same workflow then renders the split-screen screenshot used in the README (`npm run screenshot`, see
[Screenshot](#screenshot)) and uploads it as `split-screen-screenshot-<commit>`. This workflow signs nothing,
publishes nothing and has a read-only token. When a `master` commit has passed the Windows installer, Desktop CI
and Python tests workflows, the separate `Latest build` workflow (`.github/workflows/latest-build.yml`)
republishes that commit's installer, `SHA256SUMS`, `build-info.json` and screenshot as the rolling
`latest-build` GitHub Release, under stable names (the installer becomes
`adversarial-wiki-win-x64-unsigned-setup.exe`). There is no auto-update.

Before running a downloaded installer, check it against `SHA256SUMS`:

```powershell
Get-FileHash -Algorithm SHA256 .\adversarial-wiki-*-setup.exe
```

Because the installer is unsigned, expect the browser's "not commonly downloaded" warning and SmartScreen's
"Windows protected your PC" (choose **More info**, then **Run anyway**). Defender heuristics may flag files in the
bundled Python runtime, and Windows 11 Smart App Control, when on, can block the app with no way to click through.

### Screenshot

`npm run screenshot` (after `npm run build` and, once, `npx install-electron` to download the Electron binary)
writes `screenshot/adversarial-wiki-split-screen.png`: the **Both sides** view at 1280 CSS pixels wide, rendered
at 1.5x. It runs the built renderer and preload through the app's own `app://wiki` protocol handler, session
hardening and web preferences in a hidden, offscreen Electron window. Only the main-process IPC handlers are
fake: they serve the hand-written example topic in `scripts/screenshot/example-topic/`. No model or network call
is made, and the run fails on any console error, blocked request or missing view. On Linux, run it under a
display (`xvfb-run -a npm run screenshot`); there it passes `--no-sandbox`, because the downloaded Electron's
`chrome-sandbox` is not setuid. Options: `--out=<file>`, `--width=`, `--height=`, `--scale=`.

After the screenshot the harness also checks the rendered layout of a generated long topic (15 claims a side,
7 questions) at 800x560 (the smallest window), 1200x800 (the default), 1366x720, 1280x800 and 700x800. It
fails when the room left between the pinned label row and the answer box is under 40% of the scroll area,
when a claim or stance cannot be scrolled fully into view, when a page width overflows, or when a Tab stop or
the claim that **Back** returns to is hidden behind the pinned parts. `--layout-only` skips the screenshot.

### App icon

`assets/icon/icon.svg` is the one source for the app icon and the website's favicons: a circle split into Side
A's cool gray and Side B's warm tan by an ink divider, inside an ink ring. The ring and divider land on whole
pixels at 16 px. `npm run icons` renders it with this repo's Electron (offscreen; under `xvfb-run -a` on Linux)
and encodes, with no image library:

- `assets/icon/png/icon-{16,24,32,48,64,128,256,512}.png`;
- `assets/icon/icon.ico` (16 to 128 px as 32-bit BMP, 256 px as PNG), which electron-builder embeds in the
  `.exe` and uses for the installer and uninstaller, and which the window uses through `dist/icons/`;
- `../site/favicon.svg`, `../site/favicon.ico` and `../site/apple-touch-icon.png`;
- `assets/icon/icons.json`, the hashes that `test/app-icon.test.ts` checks, so an edited SVG fails the tests
  until the icons are regenerated.

The outputs are committed; building the app does not run the generator. Windows caches icons, so a machine that
ran an older build can show the old icon until the shortcut is recreated or the icon cache refreshes.

## Layout

| Path | Contents |
|---|---|
| `src/main/` | Main process: window, `app://wiki` protocol, navigation and permission lock-down, IPC handlers, external-link confirmation, Python helper lifecycle, settings and encrypted key storage, topic library service, source copying and compile jobs (`compile-service.ts`), debate jobs and history (`debate-service.ts`), log file, CI self-check and helper smoke test |
| `src/preload/` | Sandboxed preload that exposes `window.wiki` |
| `src/shared/` | IPC, settings, topic, compile and debate contracts and validators shared by main, preload and renderer |
| `src/renderer/` | Page, styles and renderer scripts (no Node access): `renderer.ts` (start-up, header, Settings and first run), `library.ts` (start screen, topic list, topic screens and Both wikis), `split-view.ts` and `split-data.ts` (Both sides), `design-tokens.ts` (colors and contrast checks), `compile-screen.ts` (Sources and building), `debate-screen.ts` (Past debates), `health-screen.ts` (Check for issues), `wiki-markdown.ts` (markdown-it + DOMPurify rendering and link routing) |
| `test/` | `node --test` suites; `test/fixtures/cli-topics/` holds topics laid out as the CLI writes them, including a hostile article (the Con side is stored as `con-side/`, since Git for Windows cannot check out a `con` folder, and tests copy it to the real layout) |
| `scripts/` | esbuild bundling, fuse verification, the Python bundle build (`build_python_bundle.py`), installer build info and `SHA256SUMS` (`write-build-info.mjs`), the installer smoke test (`windows-installer-smoke*.ps1`) and the README screenshot harness (`capture-screenshot.mjs`, `screenshot/`) |
| `assets/icon/` | The app icon source (`icon.svg`) and the files `npm run icons` generates from it (`scripts/generate-icons.mjs`, `scripts/icons/`) |
| `resources/python/` | Bundled Python runtime, generated by `npm run bundle:python` (not committed) |
