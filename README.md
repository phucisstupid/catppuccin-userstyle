# Catppuccin Web Theme

Soothing pastel **Catppuccin** themes for Chrome and Firefox (Manifest V3) — fast, zero-flash, and faithful to every website's native layout.

## Features

- **All 4 Flavors & 14 Accents**: **Latte**, **Frappé**, **Macchiato**, and **Mocha** with optional **OLED Crust** mode and automatic system light/dark switching.
- **129 Curated Websites**: Powered by official [`catppuccin/userstyles`](https://github.com/catppuccin/userstyles) (including updated YouTube and Gmail fixes) plus custom **Discord** and **GitLab** themes and a **7TV** Twitch overlay.
- **Universal Adaptive Fallback**: Cleanly themes any other website while preserving images, videos, canvases, and SVGs.
- **656 Web File Explorer Icons**: Flavor-synced Catppuccin file & folder icons from [`catppuccin/web-file-explorer-icons`](https://github.com/catppuccin/web-file-explorer-icons) enabled by default across GitHub, GitLab, Gitea, Codeberg/Forgejo, Bitbucket, Tangled, SourceHut, and self-hosted Git domains (customizable or toggleable in Settings).
- **Zero-Flash & Per-Site Controls**: Instant `document_start` theming with per-domain rules, custom CSS, JSON backup import/export, and `Alt+Shift+C` quick toggle.

## Build from Source

Requires **Node.js 20+** (and `zip` for `.zip`/`.xpi` packaging). Builds run 100% offline after `npm install`:

```bash
npm install
npm run build:all   # Compiles styles + file icons and builds dist/chrome & dist/firefox
```

To package distributable archives (`dist/catppuccin-chrome.zip` and `dist/catppuccin-firefox.xpi`):

```bash
npm run package
```

## Install Locally

### Chrome / Brave / Edge / Arc / Vivaldi (Chrome 109+)
1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select `dist/chrome`.

### Firefox (Firefox 109+)
1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…** and select `dist/firefox/manifest.json`.

## Usage

- **Toolbar Popup**: Switch flavors and accents live, toggle theming globally or for the current site, and choose `Auto`, `Curated`, `Adaptive`, or `Off`.
- **Keyboard Shortcut**: Press **`Alt+Shift+C`** to toggle theming on the current website (customizable in your browser's extension shortcut settings).
- **Settings Dashboard**: Click **Settings & Sites** in the popup to configure OLED Crust, system theme pairing, **File Explorer Icons** (enabled by default across all 7 platforms, with **Enable All / Disable All**, monochrome, and per-platform controls), all 129 curated sites, per-domain rules/custom CSS, and JSON backup import/export.

## Documentation

- [Architecture & Technical Reference](docs/architecture.md) — theming pipeline, offline compilers, zero-flash design, directory layout, and full script reference.
- [Agent Engineering Rules](AGENTS.md) — strict theme-only rules and verification checklist for contributors and coding agents.

## Credits & Licenses

- Official palette and vendored userstyles from [`catppuccin/userstyles`](https://github.com/catppuccin/userstyles) (MIT License).
- File explorer icon selectors and 656 SVG icons from [`catppuccin/web-file-explorer-icons`](https://github.com/catppuccin/web-file-explorer-icons) (v1.7.1, MIT) and [`catppuccin/vscode-icons`](https://github.com/catppuccin/vscode-icons) (v1.26.0, MIT). Full license texts are preserved in `vendor/catppuccin-file-explorer-icons/`.
