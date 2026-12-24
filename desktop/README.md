# Adversarial Wiki desktop

The Windows desktop shell for Adversarial Wiki, built with Electron 45, TypeScript and esbuild, and packaged
with electron-builder as an unsigned, per-user x64 NSIS installer. This package is a secure scaffold: the
screens and the bundled Python helper arrive in later issues. The command-line tool in the repository root is
unchanged and does not need this package.

Security decisions and the Electron checklist status are in [SECURITY.md](SECURITY.md).

## Develop

Requires Node 24 (see `.nvmrc`).

```bash
cd desktop
npm ci
npm run check        # typecheck, node --test, build
npm start            # build and run the app
```

## Package

```bash
npm run package:dir  # unpacked app in release/ (fuses applied)
npm run verify:fuses # read the fuses back from the packaged executable
npm run package:win  # Windows x64 NSIS installer, unsigned, not published
```

Set `CSC_IDENTITY_AUTO_DISCOVERY=false` so electron-builder never looks for a signing certificate.

## Layout

| Path | Contents |
|---|---|
| `src/main/` | Main process: window, `app://wiki` protocol, navigation and permission lock-down, IPC handlers, external-link confirmation, runtime self-check |
| `src/preload/` | Sandboxed preload that exposes `window.wiki` |
| `src/shared/` | IPC contract and validators shared by main and preload |
| `src/renderer/` | Page, styles and renderer script (no Node access) |
| `test/` | `node --test` suites |
| `scripts/` | esbuild bundling and fuse verification |
