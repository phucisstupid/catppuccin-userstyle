# Catppuccin Web Theme

A fast, zero-FOUC **Catppuccin** theming extension for **Chrome** and **Firefox** (Manifest V3) featuring all 4 official flavors (**Latte**, **Frappé**, **Macchiato**, **Mocha**), all 14 pastel accents, OLED Crust mode, **129 curated websites** (127 official upstream `catppuccin/userstyles` compiled byte-for-byte — including YouTube `PR #2341 + 2026 v2_0 Fix` — plus custom **Discord** and **GitLab** adapters and a **7TV Twitch** companion overlay), and a smart universal adaptive engine for the rest of the web.

## Architecture & Key Highlights

- **100% Byte-for-Byte Upstream Color Fidelity (127 Working Sites)**:
  - Vendored offline from [`catppuccin/userstyles`](https://github.com/catppuccin/userstyles) (`lib/std/v1.less` + all 64 external syntax `@import` CSS assets) with **YouTube sourced from PR #2341 + 2026 `v2_0` DOM & token fixes** (working cleanly across both native Light and Dark YouTube).
  - Compiled at build time with official `less@4.9.1` and `usercss-meta` into compact tokenized slot-table JSON bundles (`generated/styles/*.json` → `dist/<target>/styles/*.json`) covering all **4 flavors × 14 accents** with zero runtime LESS overhead and zero data-URI SVG / LESS color-operation regressions.
  - Excludes known-broken or unsafe upstream styles (`lingva`, `perplexity`, `stylus`, placeholder self-hosted templates, `microsoft-word`, and cross-site third-party extension overlays).
- **Zero-Bloat Lazy Delivery & Zero-Fingerprinting**:
  - `content.js` carries only a pre-indexed URL matcher (~0.006 ms average lookup), the 2 custom adapters (**Discord**, **GitLab**), and the universal adaptive engine.
  - Matched upstream bundles are fetched on demand inside `background.js` (with a 24-entry in-memory LRU cache) and instantiated in ~0.2–2 ms — `styles/*` are **never** exposed in `web_accessible_resources`.
  - Supports multi-style overlay layering (e.g., `twitch` + `seventv-twitch` on `twitch.tv`) and curated iframe theming (`all_frames: true`, e.g. GitHub Mermaid/ipynb frames).
- **Zero-FOUC `document_start` + 3-Layer CSP Resilience**:
  - Stamps an immediate root backdrop (`background-color` + `color-scheme`) at `document_start` before `document.head` exists, then swaps in the exact compiled stylesheet without flashes.
  - Uses `<style>` injection (avoiding Firefox Xray `adoptedStyleSheets` failures) with automatic `scripting.insertCSS` / `scripting.removeCSS` fallback via the background worker on strict-CSP pages.
- **Official Catppuccin v1.7+ Palette + OLED Crust**:
  - All 4 flavors × 26 colors with WCAG 2.1 luminance/contrast helpers, dynamic `--ctp-accent-fg` selection, `color-scheme` sync, and optional **OLED Crust** deepening across both custom and compiled upstream dark styles.
- **Smart Universal Adaptive Engine (Top-Frame Only)**:
  - Themes any unadapted site using monotonic Catppuccin surface elevation, subtle hue-matched dark callout tints for pastel banners, contrast-boosted text, and strict protection for `<img>`, `<video>`, `<canvas>`, `<picture>`, and `<svg>` artwork.
- **Full Per-Site Control & Live Catppuccin UI**:
  - Exact and parent-domain rules (`github.com` applies to `gist.github.com`), mode overrides (`Auto`, `Curated`, `Adaptive`, `Off`), per-site flavor/accent/Custom CSS overrides, searchable 130-entry adapter catalog with caveat/PR badges, JSON backup export/import, and `Alt+Shift+C` quick toggle.

## Project Structure

```text
manifests/
  base.json                       # Shared MV3 permissions, content_scripts (document_start, all_frames), UI, commands
  chrome.json                     # Chrome MV3 service_worker overlay
  firefox.json                    # Firefox MV3 background.scripts + gecko & AMO data_collection_permissions overlay
vendor/catppuccin-userstyles/     # Offline vendored upstream lib/, 127 working styles (YouTube PR #2341), external CSS
generated/styles/                 # 128 compiled tokenized style bundles (127 primary + seventv-twitch overlay)
public/icons/                     # Crisp SVG + RGBA PNG icons (16, 32, 48, 128 px)
scripts/
  compile-userstyles.ts           # Offline LESS compiler, @-moz-document unwrapper, slot-table extractor & --verify suite
  build.ts                        # Dual Chrome & Firefox esbuild bundler + styles copier + .zip/.xpi packager
  generate-icons.ts               # Reproducible supersampled PNG + SVG icon generator
src/
  shared/                         # Palette, contracts, defaults, browser API, storage, messaging, style-template engine
  background/                     # Cross-browser MV3 service worker / event page, LRU style renderer, CSP CSS fallback
  adapters/                       # 130-entry catalog (128 upstream + Discord & GitLab) + pre-indexed URL matcher
  content/                        # Zero-FOUC injector, base CSS, universal adaptive engine, SPA/system observer
  ui/                             # Live-themed Popup and 4-tab Options dashboard
tests/                            # Vitest unit, integration, CSS/manifest validation, and Chromium visual suites
```

## Build & Development

Requires **Node.js 20+** and `zip` (for `--zip` packaging).

> **Fresh Clone Quick Start**: `generated/styles/` (~12.6 MiB of compiled JSON bundles) is gitignored to keep repository history lean, while `vendor/catppuccin-userstyles/` and `src/adapters/generated/upstream-catalog.ts` are tracked so `npm run typecheck` works immediately and full builds run 100% offline:
>
> ```bash
> npm install && npm run compile:styles && npm run build:strict
> # Or use the combined script:
> npm install && npm run build:all
> ```

```bash
# Install dev dependencies (esbuild, less, usercss-meta, typescript, vitest, happy-dom)
npm install

# Compile all 128 upstream userstyle bundles offline from vendor/catppuccin-userstyles/
npm run compile:styles

# Compile and verify 100.000% byte-for-byte LESS fidelity against fresh less.render()
npm run compile:styles:verify

# Compile styles + run strict Chrome & Firefox MV3 production build in one command
npm run build:all

# Regenerate SVG & PNG icons (already committed in public/icons/)
npm run icons

# Strict TypeScript check
npm run typecheck

# Run full Vitest test suite
npm test

# Build production Chrome & Firefox MV3 extensions (dist/chrome, dist/firefox)
npm run build

# Build unminified dev bundles with linked sourcemaps
npm run build:dev

# Build a single browser target
npm run build:chrome
npm run build:firefox

# Strict production build (verifies all entrypoints, UI assets, and >=100 compiled style bundles)
npm run build:strict

# Strict production build + packaged distributables:
#   dist/catppuccin-chrome.zip
#   dist/catppuccin-firefox.xpi
npm run package
```

## Installation

### Chrome, Brave, Edge, Arc, Vivaldi (Chromium MV3 — Chrome 109+)
1. Run `npm run build:strict` (run `npm run compile:styles` first if `generated/styles/` is not built).
2. Open `chrome://extensions` (or your browser's Extensions page).
3. Enable **Developer mode** in the top-right corner.
4. Click **Load unpacked** and select the `dist/chrome` directory.

### Firefox (MV3 — Firefox 109+)
1. Run `npm run build:strict` (or `npm run package` to build `dist/catppuccin-firefox.xpi`).
2. Open `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on…** and select `dist/firefox/manifest.json`.

## Usage & Shortcuts

- **Toolbar Popup**: Click the Catppuccin icon to toggle theming globally or for the active site, switch between **Latte / Frappé / Macchiato / Mocha**, pick any of the **14 accents**, toggle **Auto (System)** light/dark pairing, select engine mode (**Auto / Curated / Adaptive / Off**), and view matched styles (including overlays like `Twitch + 7TV`) plus live injection telemetry.
- **Keyboard Shortcut**: Press **`Alt+Shift+C`** to toggle Catppuccin theming for the current website (customizable via `chrome://extensions/shortcuts` or Firefox Add-ons → Manage Extension Shortcuts).
- **Options Dashboard**: Click **Settings & Sites** in the popup to customize OLED Crust, scrollbars/selection, Auto System light/dark flavor pairings, search/filter all **130 curated adapters** (129 sites + 1 Twitch overlay), add per-domain rules & Custom CSS, tune the Universal Adaptive Engine, and export/import sanitized JSON backups.
