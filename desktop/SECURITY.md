# Desktop security baseline

This file records how the desktop shell meets each item of Electron's
[security checklist](https://www.electronjs.org/docs/latest/tutorial/security#checklist-security-recommendations)
(20 items, read from `docs/tutorial/security.md` in the Electron repository on 2026-12-24).
Every item is **Pass** or **N/A**, with the reason and where it is enforced and tested.

Threat model in one line: wiki and debate text is LLM output written from untrusted web pages, so the
renderer must treat everything it displays as hostile. A prompt-injected page must not be able to run
script, reach Node or the OS, load remote content, navigate the window or open arbitrary URLs.

Later issues that add screens, IPC channels or the Python helper must keep every row below at Pass
and update this file in the same pull request.

## Checklist

| # | Recommendation | Status | How it is met | Enforced in | Tested by |
|---|---|---|---|---|---|
| 1 | Only load secure content | Pass | The window loads only `app://wiki/index.html`, served from files inside the app's ASAR. The session cancels every request that is not an `app://wiki` asset (DevTools URLs are also allowed in unpackaged development builds only), so no HTTP, WebSocket or `file:` content can load. CSP repeats this (`default-src 'none'`, `connect-src 'none'`). | `src/main/policy.ts` (`isAllowedRequestUrl`), `src/main/harden.ts` (`hardenSession`) | `test/policy.test.ts`, `test/harden.test.ts`; self-check "remote fetch blocked" |
| 2 | Do not enable Node.js integration for remote content | Pass | `nodeIntegration`, `nodeIntegrationInWorker` and `nodeIntegrationInSubFrames` are all `false`. There is no remote content (item 1). | `src/main/policy.ts` (`secureWebPreferences`) | `test/policy.test.ts`; self-check "no Node globals in renderer" |
| 3 | Enable context isolation | Pass | `contextIsolation: true`. The preload talks to the page only through `contextBridge`. | `src/main/policy.ts`, `src/preload/preload.ts` | `test/policy.test.ts`; self-check "only window.wiki API exposed" |
| 4 | Enable process sandboxing | Pass | `sandbox: true` on every window and `app.enableSandbox()` before `ready`. The preload is a single esbuild bundle because sandboxed preloads cannot `require` local files. | `src/main/policy.ts`, `src/main/main.ts`, `scripts/build.mjs` | `test/policy.test.ts`; self-check "renderer process sandboxed" (Windows reports `sandboxed: true`) |
| 5 | Handle session permission requests from remote content | Pass | Permission request, permission check, device and display-media handlers deny everything. The app needs no browser permissions. | `src/main/harden.ts` (`hardenSession`) | `test/harden.test.ts` |
| 6 | Do not disable `webSecurity` | Pass | `webSecurity: true` is pinned. | `src/main/policy.ts` | `test/policy.test.ts` |
| 7 | Define a Content Security Policy | Pass | Strict CSP sent as a header on **every** `app://` response, including 404 and 405 errors, and repeated in a `<meta>` tag: `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; manifest-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`. No `unsafe-inline`, no `unsafe-eval`, no remote sources. `index.html` has no inline script, style or event handler. | `src/main/policy.ts` (`CONTENT_SECURITY_POLICY`), `src/main/renderer-protocol.ts`, `src/renderer/index.html` | `test/csp.test.ts`; self-check "CSP header on every app:// response", "eval blocked by CSP", "inline script blocked by CSP" |
| 8 | Do not enable `allowRunningInsecureContent` | Pass | `allowRunningInsecureContent: false` is pinned. | `src/main/policy.ts` | `test/policy.test.ts` |
| 9 | Do not enable experimental features | Pass | `experimentalFeatures: false` is pinned. | `src/main/policy.ts` | `test/policy.test.ts` |
| 10 | Do not use `enableBlinkFeatures` | Pass | Never set; the test asserts the key is absent from the pinned preferences. | `src/main/policy.ts` | `test/policy.test.ts` |
| 11 | Do not use `allowpopups` for WebViews | N/A | The app uses no `<webview>`: `webviewTag: false`, and `will-attach-webview` is cancelled on every WebContents as a second guard. | `src/main/policy.ts`, `src/main/harden.ts` | `test/harden.test.ts` ("never attaches a webview") |
| 12 | Verify WebView options before creation | N/A | Same as item 11: no webview can attach, so there are no webview options to verify. | `src/main/harden.ts` | `test/harden.test.ts` |
| 13 | Disable or limit navigation | Pass | `will-navigate`, `will-frame-navigate` and `will-redirect` are cancelled for every URL except the renderer entry point, on every WebContents (`web-contents-created`). Every click on a link in the page is cancelled before it can navigate: a `[[wiki-link]]` opens its page inside the app, an `http(s)` link goes to the confirmed external-link flow, and any other link (`file:`, `javascript:`, `data:`, UNC, custom handlers) does nothing. Middle-clicks on links are cancelled too. | `src/main/harden.ts` (`hardenWebContents`), `src/main/main.ts`, `src/renderer/wiki-markdown.ts` (`routeLinkClick`), `src/renderer/renderer.ts` | `test/harden.test.ts`, `test/policy.test.ts`, `test/wiki-markdown.test.ts` ("a file:// link does nothing"), `test/renderer-boot.test.ts`; self-check "navigation blocked" |
| 14 | Disable or limit creation of new windows | Pass | `setWindowOpenHandler` returns `{ action: 'deny' }` for every URL on every WebContents. A denied `http(s)` URL is passed to the confirmation step (item 15) and is never opened in an Electron window. | `src/main/harden.ts` | `test/harden.test.ts`; self-check "window.open denied and routed to confirmation" |
| 15 | Do not use `shell.openExternal` with untrusted content | Pass | `shell.openExternal` is called from one place, after (a) a scheme filter that allows only `http:` and `https:` URLs with a host, no credentials, no whitespace, control characters or backslashes, and at most 2,048 characters; (b) a dialog that shows the exact URL and defaults to Cancel; (c) a second filter pass on the confirmed string. Only one dialog can be open at a time. `file:`, `javascript:`, `ms-*`, `search-ms:`, UNC and other handler URLs are refused before any prompt. | `src/shared/ipc-contract.ts` (`parseExternalUrl`), `src/main/external-links.ts`, `src/main/main.ts` | `test/ipc-contract.test.ts`, `test/external-links.test.ts`, `test/ipc-handlers.test.ts`; self-check "non-http external link refused" |
| 16 | Use a current version of Electron | Pass | Electron 45.8.2, the current stable major on 2026-12-24 (supported lines: 45, 44, 43). See the upgrade plan below. | `package.json` | `test/packaging-config.test.ts` (pins major 45 and exact versions) |
| 17 | Validate the `sender` of all IPC messages | Pass | Every handler first checks that the message came from the **main frame** of a window the shell created, whose `senderFrame.origin` is `app://wiki` and whose URL is on `app://wiki`. Otherwise it throws one generic `IPC request rejected` error. Every argument is then validated (exact count, type and format); a validation failure gets the same generic error. A handler that fails for any other reason throws one generic `The request could not be completed` error: no stack trace, path, credential-store detail or upstream error text reaches the renderer, and the detail (error name and code only) goes to the main-process log. The preload also validates results and copies only the known fields before handing them to the page. Topic names are checked with the core's rules, wiki page and source file names must be one portable file name of an allowed type, side and mode are enums, and compile options are an exact set of fields (stances at most 2,000 characters, auto mode only). Helper replies for the topic library are parsed down to the fields the library shows (no filesystem paths). Compile and source failures reach the page only as a reason code and a fixed message chosen by the main process. Compile and debate events go only to the app window (`webContents.send` after the same trusted-window check), and the preload checks each event and passes on its fields only, never the Electron event object. Debate questions (at most 4,000 characters) and answers (at most 20,000, never `stop` or `exit`) must be non-empty text without control characters other than tab and newline, and a debate id must be one plain folder name (no separators, `:`, `.` or `..`). Debate failures reach the page only as a reason code and a fixed message chosen by the main process. | `src/main/ipc.ts`, `src/main/policy.ts` (`isTrustedIpcSender`), `src/shared/ipc-contract.ts`, `src/shared/settings-contract.ts`, `src/shared/topics-contract.ts`, `src/shared/compile-contract.ts`, `src/shared/debate-contract.ts`, `src/main/topics-service.ts`, `src/main/compile-service.ts`, `src/main/debate-service.ts`, `src/main/main.ts` (`sendCompileEvent`, `sendDebateEvent`) | `test/ipc-handlers.test.ts` (remote, `file:`, look-alike host, port, opaque origin, mismatched origin, sub-frame, unknown window and missing frame are all rejected on every channel; malformed arguments, including traversal and reserved names on the topic channels; failing handlers give only the generic error); `test/renderer-api.test.ts`, `test/topics-contract.test.ts`, `test/topics-service.test.ts`, `test/compile-contract.test.ts`, `test/compile-service.test.ts`, `test/compile-integration.test.ts`, `test/debate-contract.test.ts`, `test/debate-service.test.ts`, `test/debate-integration.test.ts`; self-check "IPC from an untrusted window rejected by main" |
| 18 | Avoid `file://`; prefer a custom protocol | Pass | The renderer is served from the privileged standard scheme `app://wiki` by `protocol.handle`. The handler allows only GET and HEAD, an allowlist of file types, and paths inside the renderer bundle (traversal and encoded separators refused). The `GrantFileProtocolExtraPrivileges` fuse is off. | `src/main/renderer-protocol.ts`, `src/main/policy.ts` (`resolveRendererAsset`), `electron-builder.json` | `test/policy.test.ts`, `test/csp.test.ts` |
| 19 | Check which fuses you can change | Pass | Set by electron-builder at package time: `RunAsNode` off, `EnableCookieEncryption` on, `EnableNodeOptionsEnvironmentVariable` off, `EnableNodeCliInspectArguments` off, `EnableEmbeddedAsarIntegrityValidation` on, `OnlyLoadAppFromAsar` on, `LoadBrowserProcessSpecificV8Snapshot` off, `GrantFileProtocolExtraPrivileges` off. `scripts/verify-fuses.mjs` reads the fuse wire back from the packaged executable and fails CI on any mismatch. | `electron-builder.json`, `scripts/verify-fuses.mjs` | `test/packaging-config.test.ts`; CI step "Verify fuses in the packaged executable" |
| 20 | Do not expose Electron APIs to untrusted web content | Pass | The preload exposes one deeply frozen object, `window.wiki`: `app.getInfo()`, `app.openLogs()`, `shell.openExternal(url)`, and `settings.get()`, `setApiKey(key)`, `removeApiKey()`, `testApiKey()`, `chooseWorkspace('default' \| 'browse')`, `setModel(model)`, `topics.list()`, `get(topic)`, `create(name, mode)`, `readPage(topic, side, page)`, `lint(topic)`, `sources.add(topic, side, files)`, `choose(topic, side)`, `remove(topic, side, filename)`, `compile.start(topic, request)`, `cancel(topic)`, `onEvent(listener)`, and `debates.list(topic)`, `get(topic, debateId)`, `start(topic, question)`, `answer(topic, debateId, answer)`, `stop(topic)`, `onEvent(listener)`. The page never receives `ipcRenderer`, channel names, Electron event objects or any Electron object; the preload refuses channels outside the contract. The page cannot pass a filesystem path: the workspace is either the default or a folder the owner picks in a main-process dialog, the logs folder is fixed by the main process, and source files are either picked in a main-process dialog or dropped, in which case the page hands over `File` objects and the preload resolves their paths with `webUtils.getPathForFile`, which gives a path only for a file the operating system handed to the page (a `File` built by script gets none and is refused without any IPC). | `src/preload/preload.ts`, `src/shared/renderer-api.ts` | `test/renderer-api.test.ts`; self-check "only window.wiki API exposed", "a file made by script has no path to add" |

## Other hardening

- Single-instance lock; the application menu is removed in packaged builds; DevTools are off in packaged builds.
- Renderer responses also send `X-Content-Type-Options: nosniff`, `Cross-Origin-Opener-Policy: same-origin`,
  `Cross-Origin-Resource-Policy: same-origin`, `Referrer-Policy: no-referrer` and `Cache-Control: no-store`.
- No runtime npm dependencies: everything the app runs is bundled by esbuild from this package. The
  renderer bundles two libraries, pinned as dev dependencies: markdown-it 15.2.1 (MIT, with its
  dependencies `entities`, `linkify-it`, `mdurl`, `punycode.js`, `uc.micro`) and DOMPurify 3.5.2
  (MPL-2.0 or Apache-2.0). The build writes their licenses to `dist/renderer/THIRD_PARTY_NOTICES.txt`,
  which ships in the package. jsdom is used by tests only.

## Rendering untrusted wiki text

Wiki pages are model output over fetched web pages, so the topic library treats them as hostile
(`src/renderer/wiki-markdown.ts`). On top of the CSP (item 7):

1. markdown-it runs with `html: false`: raw HTML in a page is escaped and shown as text. Images are
   rendered as their alt text, so no URL is ever loaded.
2. DOMPurify sanitizes the HTML with an allowlist of formatting tags and only the `href`, `title`,
   `class`, `data-wiki-page` and `start` attributes (no `style`, `src`, `id` or event handlers), and only
   `http(s)://` or `#` URLs.
3. A DOMPurify hook rewrites every anchor: a `[[wiki-link]]` keeps only a checked page name, an external
   link keeps only a URL that passes `parseExternalUrl` (the filter in front of `shell.openExternal`), and
   any other link loses its `href` and becomes inert text. Frontmatter `sources` are linked the same way.
4. The sanitized result is inserted as a DOM fragment; every other value the library shows is set with
   `textContent`.

`[[wiki-links]]` resolve the way `adversarial-wiki lint` checks them (the link text is a page name or
slugifies to one); a broken link is shown as text. Tests: `test/wiki-markdown.test.ts` (a fixture article
with `<script>`, event handlers, `javascript:`, `file:`, `data:`, UNC and custom-scheme links, images,
forms, SVG and styles renders inert), `test/library.test.ts`, `test/renderer-boot.test.ts`.
- No signing configuration and no certificates. Builds are unsigned, per-user and need no admin rights.
- No auto-update, and electron-builder never publishes (`publish: null`, `--publish never`). The only release is the
  rolling `latest-build` GitHub Release: the `Latest build` workflow republishes the installer CI built and
  smoke-tested for a green `master` commit, under a stable name and unchanged. Only that workflow's publish job
  has a write token (`contents: write`); the build workflows are read-only.
- The OpenRouter API key is handled only by the main process; see [API key storage](#api-key-storage).

## Manual sources and compile

The Sources and building screen copies files the owner drops (or picks) into `raw/<side>/`
(`src/main/compile-service.ts`):

1. The path comes from the preload (`webUtils.getPathForFile`) or a main-process file dialog, never from
   page script (item 20). Main accepts at most 100 absolute paths per request.
2. Main `lstat`s each path without following links: a folder, a symlink or junction (including one that
   points at a regular file), a device or anything else that is not a regular file is refused. So is any
   extension but `.md`, `.txt` and `.url`, a file name the helper would refuse (leading dot, reserved
   Windows name, forbidden characters), and a file over 8 MiB.
3. The file is opened with `O_NOFOLLOW` where the OS has it, and the open handle is checked again (regular
   file, same device and inode as the `lstat`, size), so swapping the file for a link between the check
   and the read is caught. At most 8 MiB is read, and the bytes must be UTF-8 text without NUL characters.
4. Only the text and the base name go to the helper's `sources.add`; the helper never reads a path the app
   supplies, re-checks the name and content, and writes the file atomically. A `.url` file must list only
   `http(s)` URLs (a Windows Internet Shortcut is refused).
5. Refusals reach the page as a reason code from a fixed list; the page shows a fixed sentence for each.

Prompt injection: `.url` sources and auto mode download untrusted web pages, and the model output built
from them is shown in Both wikis. That text is rendered only through the sanitizer above, and compile
step text (which can quote fetched URLs) is written with `textContent`. Compiling is refused before any
request when the OS reports no network or no key is set. Tests: `test/compile-service.test.ts` (folders,
symlinks, junctions, wrong types, non-UTF-8, NUL, oversized and relative paths),
`test/compile-integration.test.ts` (the same through the IPC handlers and the real helper),
`test/compile-screen.test.ts` (hostile file names and step text stay inert).

## Debates

The Past debates screen (`src/renderer/debate-screen.ts`, `src/main/debate-service.ts`) shows text that is model
output over wiki articles compiled from untrusted web pages, so it is a prompt-injection-to-XSS path:

1. The arguments, the hidden assumptions, the clarifying questions and the whole `output.md` reach the page
   only through `WikiRenderer.renderBody`: the same markdown-it (`html: false`) and DOMPurify allowlist as
   wiki pages, with every anchor rewritten. Unlike `render`, it does not strip a leading `---` block, so
   model text cannot hide part of itself as frontmatter.
2. The question, the owner's own answers, list entries, step text and messages are written with
   `textContent`.
3. `[[wiki-links]]` in an argument resolve only against that side's page names and open in Both wikis;
   links in the assumptions and questions resolve to nothing. External links go through the confirmation
   in item 15.
4. Only `stage` and `progress` helper events are forwarded to the window. `log` and `warning` events repeat
   CLI console lines that name the debate folder and lock paths on disk, so they stay in the main process.
5. Starting a debate or a round is refused before any request when the OS reports no network or no key is
   set. Stop cancels the helper job; the helper writes nothing for a cancelled step.

Tests: `test/debate-screen.test.ts` (scripts, event handlers, `javascript:`/`file:`/`data:`/custom-scheme
and UNC links, images, iframes, styles, forms, traversal wiki links and a leading `---` block in every
panel, the rounds, the history and `output.md` all render inert), `test/renderer-boot.test.ts` (the same in
the real bundle, and a citation opening Both wikis), `test/wiki-markdown.test.ts` (`renderBody`),
`test/debate-service.test.ts` and `test/debate-integration.test.ts` (no path or key in events or results).

## Both sides view

The Both sides screen (`src/renderer/split-view.ts`, `src/renderer/split-data.ts`) is the first screen of a
topic. It adds no IPC channel and no new kind of request: it reads the same `wiki.read` pages and
`debates.list`/`debates.get` replies as Both wikis and Past debates, and sends with the same
`debates.start`/`debates.answer`/`debates.stop` calls. The text it shows is model output over untrusted
pages, so:

1. Claim names, claim lines, stances, the heading question, card headlines, the source count and date,
   the numbered questions, the owner's own echoed answer and every status line are reduced to plain text
   and written with `textContent`.
2. The only markdown it renders goes through `WikiRenderer.renderBody`, the sanitizer described above: the
   one argument sentence in each card that cites a claim, a claim page in the reader (its frontmatter is
   removed first and shown only as the source list), and the questions when they are not a plain numbered
   list. `[[wiki-links]]` in a card or in the reader resolve only against that side's page names and open
   the claim in place; links in the questions resolve to nothing.
3. A claim page's frontmatter sources become links only when they parse as `http(s)` URLs, and open in the
   browser only after the confirmation in item 15; anything else is shown as text.
4. Sending is refused before any request when the OS reports no network, no key is set, or the Past debates screen
   is running a step for the topic, and the screen says which. `stop` and `exit` are never sent as an
   answer, as in Past debates.
5. The stylesheet loads nothing: no web fonts, `@import` or `url()`, so the CSP is unchanged.

Tests: `test/split-view.test.ts` (scripts, event handlers, `javascript:`/`file:` links, images and markup in
the question, arguments, assumptions and questions all render inert; the prompt-injection fixture page in the
reader; no blocked call is made), `test/split-data.test.ts`, `test/design-tokens.test.ts` (no remote
resources in the stylesheet), `test/renderer-boot.test.ts` (the real bundle opens on this view with a hostile
debate and a citation opens the claim in place).

## Health

The Check for issues screen (`src/renderer/health-screen.ts`) shows the helper's `lint.run` result. An issue's text
quotes wiki content (a broken link's text is whatever a model wrote), so:

1. Issue texts are written with `textContent` only, never as HTML or markdown; nothing on the screen is a link
   element. Each issue about a page has a **Go to page** button that calls the library's page opener, the same
   path as a `[[wiki-link]]`.
2. Both the main process and the preload parse the reply (`parseLintStatus`): at most 10,000 issues per
   side, each text cut to 2,000 characters, a side passes exactly when it has no issues and the topic
   exactly when both sides do. An issue's page must be a page name `wiki.read` accepts (one portable `.md`
   file name), or the issue is kept without its page; the screen also offers **Go to page** only for a page the topic
   lists for that side.
3. Lint makes no model or network call. The screen never asks for the key or the network state, and the
   helper's `lint.run` works with no key configured.

Tests: `test/health-screen.test.ts` (markup in an issue stays text, every fixture topic's issues and
pages, no other channel is used), `test/topics-contract.test.ts` (traversal, reserved and non-`.md` pages
are dropped, oversized and inconsistent replies are refused), `test/renderer-boot.test.ts` (the real
bundle with no key and hostile issue text), `test/health-integration.test.ts` (the real helper with no key
matches the CLI).

## Screens and navigation

The start screen, topic screens, Settings and first run (issue #52) change only the page: no IPC
channel, preload method, main-process handler or stored format was added or changed. The start screen
calls the existing `topics.create(name, mode)` and, for web research, `compile.start` with the same
optional stances the build screen already sent (checked against the same 2,000-character limit before
any call). Topic names, side descriptions and debate text are still written with `textContent` or through
the sanitizer above, the page stays under the same strict CSP (no inline style or script), and every
visible control is wired; `test/index-html.test.ts` checks that element ids are unique and every label
names a form field, and `test/start-and-settings.test.ts` drives the start screen, first run and Settings
on the real bundle with made-up keys only.

## Bundled Python helper

The main process runs the Python core as a child process (`src/main/helper-process.ts`) and is its only
client. The renderer cannot reach it directly: the settings channels call fixed helper methods
(`configure`, `key.check`) from main-process code, and later channels must go through validated
main-process handlers too.

- **Runtime:** the official Windows embeddable CPython 3.12.10 x64 zip, checked against a pinned SHA-256
  (its MD5 matches python.org's release page), plus the locked dependencies, built by
  `scripts/build_python_bundle.py` into `resources/python/` and shipped outside the ASAR. `python312._pth`
  fixes `sys.path` to the standard-library zip, the runtime folder and `Lib\site-packages`, and never imports
  `site`. A `._pth` file also makes Python ignore `PYTHONPATH` and `PYTHONHOME`.
- **Dependencies:** installed from `uv export` of `uv.lock` with `--require-hashes`, `--only-binary :all:` and
  `--no-deps`, so nothing is resolved at build time. The build fails unless the installed distributions match
  the lock exactly (names and versions, for Windows and CPython 3.12) and `numpy` and `rank-bm25` are absent.
  CI re-checks the copy inside the packaged app with `--verify`.
- **Spawn:** `python.exe -I -m adversarial_wiki.server` by absolute path inside `resources/python`, with
  `shell: false`, a hidden console window and fixed arguments. `-I` ignores `PYTHON*` variables and the user
  site folder. The environment is built from an allowlist (system folders, temp, profile and proxy
  variables) with `PATH` set to `System32` only: no `OPENROUTER_*` or other key variables, no `ADVERSARIAL_WIKI_*`, no `PYTHON*`, and
  no other Python can be picked up. `ADVERSARIAL_WIKI_DEV_PYTHON` points development builds at a virtualenv
  and is ignored by packaged builds.
- **API key:** never in argv or the environment. It is sent in a `configure` request on the helper's stdin,
  which the helper keeps in memory and redacts from everything it writes (`docs/sidecar-protocol.md`).
  `configure` is replayed after every restart.
- **No network surface:** the helper talks over its stdin and stdout only; it opens no port.
- **Lifecycle:** a crash rejects the requests in flight and restarts the helper with exponential backoff
  (0.5 s doubling to 30 s) and gives up when 6 restarts in a row fail; a missing runtime or a protocol mismatch
  fails at once. A cancelled job gets 5 s to stop before the helper is killed and restarted. Quitting waits
  for the helper to exit after its stdin closes (5 s, then it is killed), and a last-resort kill runs on
  process exit. The helper also exits by itself when its stdin closes, so it does not outlive a main process
  that dies.
- **Unsigned-build caveats:** `python.exe` and the CPython DLLs carry the PSF's Authenticode signature, but
  the third-party wheels' `.pyd` files and the app itself are unsigned. Defender ML heuristics may flag
  unsigned code, and Windows 11 Smart App Control can block unsigned apps outright. CI records the Defender
  scan, signatures and sizes of the packaged app on every run (`python-bundle-report.json` in the
  `desktop-self-check-*` artifact) and fails if Defender reports a threat.

## API key storage

The owner types the key into a password field in Settings (or the optional first-run step). Automation and
tests never handle a real key; every test uses made-up keys and mocked or fake model calls.

- **Direction:** the key goes from the password field to the main process once (`settings:set-api-key`,
  checked against the same format the helper accepts), and the field is cleared at once. Nothing sends it
  back: every settings reply carries only `apiKey: { configured, anthropicKeyRemoved }` (two booleans), and the preload rebuilds
  replies from the known fields, so an unexpected field cannot reach the page.
- **At rest:** the main process encrypts the key with `safeStorage.encryptStringAsync` (after `ready`, and
  only when `isAsyncEncryptionAvailable()` resolves true) and writes the opaque blob to
  `<userData>/api-key.bin` with a temporary file and a rename. A blob that would contain the plaintext is
  refused. `settings.json` holds only the workspace, topics folder and model. Removing the key deletes the
  blob and sends `configure` with `api_key: null`. A blob the OS asks to re-encrypt is rewritten.
- **Windows:** `safeStorage` uses DPAPI, which protects the blob from other Windows users and from copying
  to another machine, but **not from other programs running as the same user**: any such program can ask
  DPAPI to decrypt it. That is accepted for a personal-key desktop app.
- **Linux `basic_text`:** when Electron reports the `basic_text` backend (no keyring; effectively
  plaintext), or when async encryption is unavailable on any OS, nothing is written. Settings shows a
  warning, and a key entered then is kept in memory for the current session only.
- **To the helper:** only in a `configure` request on stdin, sent after every helper handshake (so a
  restarted helper gets it again) and when the key changes. Never in argv, the environment or a file.
- **Logs:** the main process never logs the key; log lines carry error names and codes, not messages. As a
  second guard, the log file (`<logs>/main.log`, opened by "Open logs") redacts any key the app was given,
  and the helper redacts it from its own output.
- **Test key:** runs the helper's `key.check`, one `GET https://openrouter.ai/api/v1/key` request with no
  retries and a 15 s limit, which generates no tokens. 401/403, network, rate-limit and other failures map
  to fixed plain messages; upstream error text is never shown.
- **Provider:** OpenRouter only. The helper sends the key in an `Authorization: Bearer` header to the fixed
  `https://openrouter.ai/api/v1` base URL, refuses HTTP redirects (so the header cannot follow one to another
  host), and sends no `HTTP-Referer` or title header. The renderer makes no network calls and the CSP is
  unchanged.
- **Anthropic-era keys:** an Anthropic key (`sk-ant-...`) is refused by the IPC contract, by the settings
  service and by the helper's `configure`. A blob saved by an earlier version holds such a key: at start-up
  the main process deletes it without sending it anywhere (the log redactor still learns it), and Settings
  says the old key was removed and asks for an OpenRouter key.
- **Tests:** `test/settings-leak.test.ts` drives every settings action through the IPC handlers with a real
  helper child process (the stub helper) and a fake `safeStorage`, then scans every reply and error the
  renderer would get, every file under `userData` (settings, blob, logs) in UTF-8, UTF-16, base64 and hex,
  and the helper's argv and environment for the key; a second case does the same for an Anthropic key saved
  by an earlier version. `test/key-store.test.ts`, `test/settings-service.test.ts` and
  `test/settings-contract.test.ts` cover storage, removal, `basic_text`, Anthropic-era keys and the test-key
  mapping.

## CI test switches

Two switches put the app in a test mode. Both are **ignored unless the environment also sets
`ADVERSARIAL_WIKI_CI_TEST_HOOKS=1`**, which only the CI workflow does, so a packaged app launched by a
shortcut, a file association or another program with these arguments starts normally. Given both at once,
the app also starts normally. The report path must be an absolute `.json` path that does not exist yet:
reports are opened with `wx` and never overwrite a file (`src/main/test-hooks.ts`).

### Runtime self-check

`--self-check-output=<absolute path>.json` makes the app load its real renderer, run the probes named in the
table above against the real session, protocol and IPC wiring, write a JSON report and exit (0 on pass).
Every probe targets a URL that the shell blocks, so nothing leaves the machine, and the external-link
confirmation is declined automatically so nothing is opened. CI runs it against the packaged Windows build
on every pull request. It also checks that the renderer script started and that `window.wiki.topics.list()`
is answered through the helper with only the fields the library uses, and that a `File` built by page script has no path for `sources.add`. The switch only writes that report; it adds no IPC channel and grants nothing to the
renderer. The helper starts as in a normal launch and is stopped before the app exits.

### Helper smoke test

`--helper-smoke-output=<absolute path>.json` opens no window. It starts the helper in **fake mode**
(`--fake`: canned model answers, made-up search results and fetches, so nothing leaves the machine and
nothing is billed) with a placeholder key sent through `configure`, then runs an auto compile, a wiki page read, a debate,
lint, a cooperative cancel, a crash and restart, and a stop, and records the handshake times. It also starts
the helper once exactly as a normal launch does and checks that fake mode is off. Fake mode is never used
outside this switch. CI runs it against the packaged app with every Python removed from `PATH`, then checks
that no bundled Python process is left running.

A local run on Linux needs the Chromium SUID sandbox helper (`chrome-sandbox` owned by root with mode 4755)
or unprivileged user namespaces; without either, Chromium refuses to start sandboxed.

## Dependency audit

- `npm audit --omit=dev --audit-level=high` must pass; CI runs it on every pull request. On 2026-12-24 it
  reported 0 vulnerabilities (the package has no production dependencies).
- markdown-it, DOMPurify and jsdom are dev dependencies, so that audit does not cover them. On 2026-12-25
  the full `npm audit` reported no finding in any of them or their dependencies.
- The full audit (`npm audit`, including dev tools) reported 8 findings on 2026-12-24, all inside
  `electron-builder` 26.18.0's dependency tree: 1 high (`tar` 7.5.24, fixed only in 8.x, outside the `^7`
  range that `app-builder-lib` and `node-gyp` require) and 7 moderate (`minimatch` and `semver`, reported
  through `app-builder-lib`, `@electron/universal`, `dmg-builder`, `electron-builder-squirrel-windows` and
  `electron-builder`). They affect build-time tooling only, not the shipped app. `npm audit fix` does not
  resolve them; npm's only suggestion is a semver-major downgrade to `electron-builder` 25.x, which is not
  taken. Re-check on each `electron-builder` release.

## Electron upgrade plan

Electron supports the latest three majors and ships a new major about every 8 weeks. Electron 45 reaches
end of life around 2027-04-27.

- Bump the Electron major every 2 or 3 majors, and always before the pinned major leaves support
  (that is, move off 45 no later than April 2027).
- Take Electron patch releases within the pinned major as they ship, since they carry Chromium security fixes.
- On every bump: re-read the security checklist for new items, re-check the fuse list in `@electron/fuses`
  (new fuses fail closed only if added to `electron-builder.json`), and update this file and
  `test/packaging-config.test.ts`.
