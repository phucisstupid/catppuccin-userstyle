# Architecture & Technical Reference

Detailed technical architecture, build pipelines, and repository layout for **Catppuccin Web Theme** (Chrome & Firefox Manifest V3).

---

## 1. Two-Tier Theming Architecture

The extension combines **129 curated websites** (plus 1 companion overlay) with a universal adaptive fallback:

1. **127 Official Upstream Userstyles (`vendor/catppuccin-userstyles/`)**:
   - Vendored offline from [`catppuccin/userstyles`](https://github.com/catppuccin/userstyles) (`lib/std/v1.less` + 64 external syntax `@import` CSS files).
   - Includes surgical live-compatibility fixes where upstream broke on modern DOMs:
     - **YouTube**: PR #2341 + 2026 `v2_0` token & cross-polarity DOM fixes (`--yt-sys-color-baseline--*`, decoded `--t[16-hex]` tokens, wordmark, feed nudge, channel header, comments, watch rail, guide drawer, wash overlays).
     - **Gmail**: GM3 selector & surface theming matching Gmail's native layout without invented row bars.
   - Excludes known-broken or unsafe upstream styles (`lingva`, `perplexity`, `stylus`, placeholder self-hosted templates, `microsoft-word`, and cross-site third-party extension overlays).
   - Supports multi-style overlay layering (e.g., `twitch` + `seventv-twitch` on `twitch.tv`) and curated iframe theming (`all_frames: true`, e.g., GitHub Mermaid/ipynb frames).
2. **2 Custom Non-Upstream Adapters (`src/adapters/sites/`)**:
   - Hand-authored, token-first adapters for **Discord** (`discord.ts`) and **GitLab** (`gitlab.ts`) supporting all 4 flavors and 14 accents.
3. **Adaptive Engine v2 (`src/content/adaptive.ts`, Top-Frame Only)**:
   - Runs on unadapted sites (when enabled) or when a site is explicitly set to `Adaptive` mode.
   - Two-layer approach: instant semantic stylesheet (Layer A) + incremental `WeakSet`-tracked DOM color harmonizer (Layer B, `<= 4 ms` per slice).
   - Enforces monotonic Catppuccin surface elevation (`crust` → `mantle` → `base` → `surface0` → `surface1`), converts blinding light-pastel banners (`#e8f0fe`, `#fef7e0`, `#fce8e6`, etc.) into subtle dark Catppuccin tinted surfaces, preserves `<img>`/`<video>`/`<canvas>`/`<picture>`/`<svg>` and brand CTA buttons, and boosts low-contrast text to WCAG AA.

---

## 2. Offline Compilers & Tokenized Lazy Delivery

### Upstream LESS Compiler (`scripts/compile-userstyles.ts`)
- Compiles all 127 working upstream `.user.less` styles offline using `less@4.9.1` and `usercss-meta` across **4 flavors × 14 accents** (`lightFlavor = darkFlavor = <flavor>` so every Catppuccin flavor works cleanly on both native Light and Dark sites).
- Inlines all 64 external syntax `@import url(...)` CSS files offline, unwraps `@-moz-document` blocks preserving exact per-section `StyleMatchRule[]` (`domain`, `url-prefix`, `url`, `regexp`), and folds identical light/dark `@media (prefers-color-scheme)` tautologies.
- Extracts a shared template + deduplicated slot table (`flavorSlots` + `accentSlots` with `\x00<idx>\x00` markers) into compact `generated/styles/<slug>.json` bundles (**128 bundles**: 127 primary + `seventv-twitch`, ~12.6 MiB raw / ~2.06 MiB zipped).
- Runtime instantiation (`instantiateStyleBundle()` in `src/shared/style-template.ts`) is verified **100.000% byte-for-byte identical** to fresh `less.render()` (including data-URI SVG accents and LESS color operations) and runs in ~0.2–2 ms.
- Emits a zero-CSS typed catalog to `src/adapters/generated/upstream-catalog.ts` (tracked in git so `npm run typecheck` works immediately on fresh clone).

### Web File Explorer Icons Compiler (`scripts/compile-file-icons.ts`)
- Compiles all **656** CSS-variable SVGs and **2,372** file/folder/extension/language associations vendored from [`catppuccin/vscode-icons`](https://github.com/catppuccin/vscode-icons) (v1.26.0, pinned by [`catppuccin/web-file-explorer-icons`](https://github.com/catppuccin/web-file-explorer-icons) v1.7.1) into `generated/icons/file-explorer-icons.json` (~510 KiB raw / ~95 KiB zipped).
- All 4 flavors share one tokenized SVG set (`var(--vscode-ctp-<color>)`); `renderFileIconSvg()` resolves tokens to exact active-flavor hexes (or `@text` for monochrome mode) before encoding CSP-safe `data:image/svg+xml,...` URIs.
- **0 bytes** of SVG data are bundled in `content.js` — the pack is fetched lazily via `background.js` (`GET_FILE_ICONS_PACK`) only when enabled on a matching platform.

### Lazy Background Delivery & Privacy
- `src/background/index.ts` serves `GET_STYLE_CSS` (with a 24-entry in-memory LRU cache + in-flight fetch deduplication) and `GET_FILE_ICONS_PACK` (cached in memory).
- `styles/*`, `icons-pack/*`, and `prepaint/*` are **never** declared in `web_accessible_resources`, preventing websites from fingerprinting extension presence.

---

## 3. Four-Layer Zero-Flash Pipeline

To eliminate unstyled paint flashes during link navigation and SPA transitions:

1. **Native MV3 Pre-Paint CSS (`src/shared/prepaint.ts`, `dist/<target>/prepaint/*.css`)**:
   - Build emits 38 tiny static CSS files covering all 4 flavors, 3 OLED dark variants, and all `auto-<light>-<dark>` (+ OLED) `prefers-color-scheme` pairs (~16.6 KiB raw total).
   - `syncPrepaintContentScript()` registers the active file via `scripting.registerContentScripts({ id: 'ctp-prepaint', runAt: 'document_start', excludeMatches })`, painting the exact Catppuccin canvas and `color-scheme` in the browser's native C++ style layer before JS boots.
2. **Synchronous 0.1 ms Origin Fast-Cache (`src/content/fast-cache.ts`)**:
   - Persists the last rendered CSS per origin + URL bucket in `sessionStorage` (primary) and `localStorage` (cross-tab fallback, capped at 450 KB, 7-day TTL).
   - At `document_start` before any `await`, warm visits synchronously mount the full compiled stylesheet into `<style id="ctp-ext-style">` (skipping `GET_STYLE_CSS` completely when settings still match). Disabled sites synchronously stamp `data-ctp-disabled="1"`. Cold visits stamp `data-ctp-pending="1"` with a 150 ms failsafe timer.
3. **0 ms Microtask Style-Order Guard & SPA Recovery (`src/content/injector.ts`, `src/content/observer.ts`)**:
   - Re-orders or re-mounts `#ctp-ext-style` synchronously inside the `MutationObserver` microtask (zero debounce lag) and immediately on `turbo:before-render`, `turbo:render`, `turbo:load`, `yt-navigate-start`, `yt-navigate-finish`, `popstate`, and `pageshow`.
   - Uses `<style>` injection (avoiding Firefox Xray `adoptedStyleSheets` failures) with automatic `scripting.insertCSS` / `scripting.removeCSS` fallback on strict-CSP pages.
4. **Synchronous Above-the-Fold Adaptive Pass (`src/content/adaptive.ts`)**:
   - Runs one bounded synchronous slice (`<= 4 ms`) on initial start/DOMContentLoaded covering visible viewport elements before deferring remaining nodes to `requestIdleCallback`.

---

## 4. Web File Explorer Icons (`src/content/file-explorer-icons.ts`)

- Enabled by default across all **7 built-in git platforms** (**GitHub**, **GitLab**, **Gitea**, **Forgejo / Codeberg**, **Bitbucket**, **Tangled**, **SourceHut**) with one-click **Enable All Icons** / **Disable All**, per-platform switches, and user-configured **self-hosted domains** (`customDomains`) in Settings.
- Non-destructive SPA-safe design: never inserts or deletes child DOM nodes; tags matched rows with `data-catppuccin-file-explorer-icons` and injects minimal CSS only for icons present on the current page (`usedIcons`).
- Syncs automatically to the active flavor (`Latte`, `Frappé`, `Macchiato`, `Mocha`), `specificFolders`, and `monochrome` settings with sub-millisecond hot-swaps.

---

## 5. Project Layout

```text
manifests/
  base.json                            # Shared MV3 permissions, content_scripts (document_start, all_frames), UI, commands
  chrome.json                          # Chrome MV3 service_worker overlay (Chrome 109+)
  firefox.json                         # Firefox MV3 background.scripts + gecko & AMO data_collection_permissions (Firefox 109+)
vendor/
  catppuccin-userstyles/               # Offline vendored upstream lib/, 127 working styles, 64 external syntax CSS files
  catppuccin-file-explorer-icons/      # Offline vendored 656 CSS-var SVGs, 2,372 associations, upstream MIT licenses
generated/                             # Gitignored build artifacts (compiled offline from vendor/)
  styles/                              # 128 compiled tokenized style bundles (*.json)
  icons/                               # Compiled file-explorer-icons.json pack
public/icons/                          # Crisp SVG + RGBA PNG extension icons (16, 32, 48, 128 px)
scripts/
  compile-userstyles.ts                # Offline LESS compiler, @-moz-document unwrapper, slot-table extractor & --verify
  compile-file-icons.ts                # Offline 656-SVG & 2,372-association pack compiler & --verify
  build.ts                             # Dual Chrome & Firefox esbuild bundler, prepaint/styles/icons-pack emitter & .zip/.xpi packager
  generate-icons.ts                    # Reproducible supersampled PNG + SVG extension icon generator
src/
  shared/                              # Palette, contracts, defaults, browser API, storage, messaging, style-template, file-icons, prepaint
  background/                          # Cross-browser MV3 service worker / event page, LRU style & icon loaders, prepaint sync, CSP fallback
  adapters/                            # 130-entry catalog (128 upstream + Discord & GitLab) + pre-indexed URL matcher
  content/                             # Zero-flash fast-cache, injector, base CSS, adaptive engine v2, file-explorer-icons, observer
  ui/                                  # Live-themed Popup and 5-tab Options dashboard
tests/                                 # Vitest unit, integration, manifest, fidelity, zero-flash, and Chromium visual suites
docs/
  architecture.md                      # This technical reference
```

---

## 6. NPM Scripts Reference

| Script | Description |
|---|---|
| `npm run build:all` | Compile all 128 upstream styles + 656 file explorer icons + strict Chrome & Firefox MV3 build |
| `npm run compile:styles` | Compile all 128 upstream userstyle bundles offline into `generated/styles/` |
| `npm run compile:styles:verify` | Compile and verify 100.000% byte-for-byte LESS fidelity against fresh `less.render()` |
| `npm run compile:icons` | Compile all 656 file explorer icons & 2,372 associations offline into `generated/icons/` |
| `npm run compile:icons:verify` | Compile and audit all 656 SVGs, 2,372 associations, and MIT license files |
| `npm run build` | Production esbuild build for Chrome (`dist/chrome`) and Firefox (`dist/firefox`) |
| `npm run build:dev` | Unminified dev build with linked sourcemaps |
| `npm run build:chrome` / `build:firefox` | Build a single browser target |
| `npm run build:strict` | Production build that fails if any entrypoint, UI asset, icon pack, or style bundle is missing |
| `npm run package` | Strict production build + packaged `dist/catppuccin-chrome.zip` and `dist/catppuccin-firefox.xpi` |
| `npm run icons` | Regenerate extension icons in `public/icons/` |
| `npm run typecheck` | Strict TypeScript type-check (`tsc --noEmit`) |
| `npm test` / `npm run test:watch` | Run full Vitest suite |
| `npm run clean` | Remove `dist/` |
