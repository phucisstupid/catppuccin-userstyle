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
   - Hand-authored, token-first adapters for **Discord** (`discord.ts`) and **GitLab** (`gitlab.ts`) supporting all 4 flavors and 14 accents, compiled into lazy `generated/styles/{discord,gitlab}.json` bundles so `content.js` ships 0 bytes of site CSS.
3. **Adaptive Engine v2 (`src/content/adaptive.ts`, Top-Frame Only)**:
   - Runs on unadapted sites (when enabled) or when a site is explicitly set to `Adaptive` mode.
   - Two-layer approach: instant semantic stylesheet (Layer A) + incremental `WeakSet`-tracked DOM color harmonizer (Layer B, `<= 4 ms` per slice).
   - Enforces monotonic Catppuccin surface elevation (`crust` → `mantle` → `base` → `surface0` → `surface1`), converts blinding light-pastel banners (`#e8f0fe`, `#fef7e0`, `#fce8e6`, etc.) into subtle dark Catppuccin tinted surfaces, preserves `<img>`/`<video>`/`<canvas>`/`<picture>`/`<svg>` and brand CTA buttons, and boosts low-contrast text to WCAG AA.

---

## 2. Offline Compilers & Tokenized Lazy Delivery

### Upstream LESS Compiler (`scripts/compile-userstyles.ts`)
- Compiles all 127 working upstream `.user.less` styles (plus `seventv-twitch` and custom `discord` & `gitlab`) offline using `less@4.9.1` and `usercss-meta` across **4 flavors × 14 accents** (`lightFlavor = darkFlavor = <flavor>` so every Catppuccin flavor works cleanly on both native Light and Dark sites), with content-hashed incremental caching (`.cache/userstyles-compile.json`, `~0.03 s` warm rebuilds).
- Inlines all 64 external syntax `@import url(...)` CSS files offline, unwraps `@-moz-document` blocks preserving exact per-section `StyleMatchRule[]` (`domain`, `url-prefix`, `url`, `regexp`), and folds identical light/dark `@media (prefers-color-scheme)` tautologies.
- Emits compact **Schema v2** tokenized bundles (`generated/styles/<slug>.json`, **130 bundles**, `~4.05 MiB` raw / `~0.88 MiB` zipped): unified 4-flavor template groups, backtick `` ` `` slot delimiters, optional `accentSlots`, and a bundle-level `shared` SVG & rule-body pool referenced via recursive `` `s<idx>` `` tokens.
- Runtime instantiation (`instantiateStyleBundle()` in `src/shared/style-template.ts`) uses slot-level cached OLED deepening (`WeakMap`-memoized per group/flavor) and is verified **100.000% byte-for-byte identical** to fresh `less.render()` (664/664 LESS + 390/390 OLED checks) in `~0.03–0.3 ms`.
- Emits a zero-CSS typed catalog (`src/adapters/generated/upstream-catalog.ts`) for Background/Options and a minimal zero-description matcher (`src/adapters/generated/upstream-matcher.ts`) for `content.js` (both tracked in git so `npm run typecheck` works immediately on fresh clone).

### Web File Explorer Icons Compiler (`scripts/compile-file-icons.ts`)
- Compiles all **656** CSS-variable SVGs and **2,372** file/folder/extension/language associations vendored from [`catppuccin/vscode-icons`](https://github.com/catppuccin/vscode-icons) (v1.26.0, pinned by [`catppuccin/web-file-explorer-icons`](https://github.com/catppuccin/web-file-explorer-icons) v1.7.1) into a compact **Schema v2** pack at `generated/icons/file-explorer-icons.json` (`~387 KiB` raw / `~94 KiB` zipped) with stripped `16×16` `<svg>` wrappers, hoisted `<g>` tags, `~0`–`~f` 16-color tokens, and lazily expanded inverted association maps.
- All 4 flavors share one tokenized SVG set; `renderFileIconSvg()` resolves tokens to exact active-flavor hexes (or `@text` for monochrome mode) before encoding CSP-safe `data:image/svg+xml,...` URIs.
- **0 bytes** of SVG data or File Explorer Icon provider code are bundled in `content.js` — `FileExplorerIconsEngine` lives in a dedicated dynamic MV3 script (`file-icons.js`) registered only for enabled git platforms and `customDomains`, fetching `GET_FILE_ICONS_PACK` lazily via `background.js`.

### Lazy Background Delivery & Privacy
- `src/background/index.ts` serves `GET_STYLE_CSS` (with a 24-entry bundle LRU cache, a 16-entry cross-URL rendered-CSS LRU cache, and in-flight fetch deduplication), `GET_FILE_ICONS_PACK` (cached in memory), `enrichPageDiagnostics()`, and serialized MV3 script sync (`syncPrepaintContentScript` + `syncFileIconsContentScript` with live `scripting.executeScript` injection for open git tabs).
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

## 4. Web File Explorer Icons (`src/content/file-explorer-icons.ts`, `src/content/file-icons-entry.ts`)

- Enabled by default across all **7 built-in git platforms** (**GitHub**, **GitLab**, **Gitea**, **Forgejo / Codeberg**, **Bitbucket**, **Tangled**, **SourceHut**) with one-click **Enable All Icons** / **Disable All**, per-platform switches, and user-configured **self-hosted domains** (`customDomains`) in Settings.
- Delivered via a dedicated dynamic MV3 script (`ctp-file-icons` → `file-icons.js`, `run_at: 'document_end'`, top-frame only) registered strictly on enabled git hosts + `customDomains` (with live `scripting.executeScript` injection on already-open tabs when enabled), communicating with `content.js` through an isolated-world bridge (`window.__ctpFileIconsRuntime`) so `content.js` stays lean (`~83.5 KiB`) across 99.5% of the web.
- Non-destructive SPA-safe design: never inserts or deletes child DOM nodes; tags matched rows with `data-catppuccin-file-explorer-icons`, processes incremental `MutationObserver` deltas without rescanning unrelated DOM mutations, and injects minimal CSS only for icons present on the current page (`usedIcons`).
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
  styles/                              # 130 Schema v2 compiled tokenized style bundles (*.json)
  icons/                               # Schema v2 compiled file-explorer-icons.json pack
public/icons/                          # Crisp SVG + RGBA PNG extension icons (16, 32, 48, 128 px)
scripts/
  compile-userstyles.ts                # Offline LESS compiler, incremental cache, @-moz-document unwrapper, Schema v2 slot/shared-pool extractor & --verify
  compile-file-icons.ts                # Offline 656-SVG & 2,372-association Schema v2 pack compiler & --verify
  build.ts                             # Parallel Chrome & Firefox esbuild bundler (incl. file-icons.js), UI HTML/CSS minifier, prepaint/styles/icons-pack emitter & zip -9 packager
  generate-icons.ts                    # Reproducible supersampled PNG + SVG extension icon generator
src/
  shared/                              # Palette, contracts, defaults, browser API, storage, messaging, style-template (shared pool + slot OLED), file-icons, prepaint
  background/                          # Cross-browser MV3 service worker / event page, bundle & rendered-CSS LRU caches, prepaint & file-icons sync, CSP fallback
  adapters/                            # 130-entry catalog (upstream-catalog.ts) + lean zero-description URL matcher (upstream-matcher.ts) + Discord & GitLab sources
  content/                             # Zero-flash fast-cache, injector, base CSS, adaptive engine v2, dynamic file-icons-entry.ts & file-explorer-icons.ts, observer
  ui/                                  # Live-themed Popup and 5-tab Options dashboard
tests/                                 # Vitest unit, integration, manifest, fidelity, zero-flash, performance audit, and Chromium visual suites
docs/
  architecture.md                      # This technical reference
```

---

## 6. NPM Scripts Reference

| Script | Description |
|---|---|
| `npm run build:all` | Compile all 130 style bundles + 656 file explorer icons + strict Chrome & Firefox MV3 build |
| `npm run compile:styles` | Compile all 130 Schema v2 style bundles offline into `generated/styles/` (incrementally cached) |
| `npm run compile:styles:verify` | Compile and verify 100.000% byte-for-byte LESS & OLED fidelity against fresh `less.render()` |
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
