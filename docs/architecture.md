# Architecture & Technical Reference

Detailed technical architecture, offline build pipelines, security/privacy boundaries, and repository layout for **Catppuccin Web Theme** (Chrome & Firefox Manifest V3).

---

## 1. Two-Tier Theming Architecture

The extension combines **129 curated websites** (plus 1 companion overlay = **130 lazy style bundles**) with a universal adaptive fallback:

1. **127 Official Upstream Userstyles (`vendor/catppuccin-userstyles/`)**:
   - Vendored offline from [`catppuccin/userstyles`](https://github.com/catppuccin/userstyles) (`lib/lib.less`, `lib/std/v1.less`, `lib/mediawiki/v1.less` + 64 external syntax `@import` CSS files + preserved MIT `LICENSE`).
   - Includes verified live-compatibility fixes where upstream broke on modern DOMs:
     - **YouTube**: PR #2341 + 2026 `v2_0` token & cross-polarity DOM fixes (`--yt-sys-color-baseline--*`, decoded `--t[16-hex]` tokens, wordmark, feed nudge, channel header, comments, watch rail, guide drawer, wash overlays).
     - **Gmail**: GM3 selector & surface theming matching Gmail's native layout without invented row bars, with case-insensitive white HTML newsletter legibility protection.
     - **Verified upstream fix PRs**: Twitter/X (`#2400`), Google Drive (`#2360`), Ollama (`#2375`), DuckDuckGo (`#2395`), Wikipedia (`#2083`), Google Gemini (`#2384`), ListenBrainz (`#2168`), Spotify Web (`#2315` + Latte contrast fix), and Google account/apps iframe (`#2365`).
   - Excludes known-broken or unsafe upstream styles (`lingva`, `perplexity`, `stylus`, placeholder self-hosted templates, `microsoft-word`, and cross-site third-party extension overlays).
   - Supports multi-style overlay layering (e.g., `twitch` + `seventv-twitch` on `twitch.tv`) and curated iframe theming: `manifests/base.json` runs `content.js` top-frame only (`all_frames: false`, so zero `content.js` code evaluates in unrelated ad/embed iframes), while `src/background/script-sync.ts` registers a dynamic `ctp-curated-frames` script (`allFrames: true`, `runAt: 'document_start'`) scoped strictly to dedicated curated iframe host/path patterns (`viewscreen.githubusercontent.com`, `notebooks.githubusercontent.com`, `ogs.google.com`, YouTube `/embed/*` and `/live_chat*`, MDN `interactive-examples.mdn.mozilla.net`, Twitch `discuss.dev.twitch.com/embed/topics*`, Discord `/widget*`, and Spotify `/embed/*`) — zero double-evaluation on ordinary top-level pages (dedicated iframe patterns like `/embed/*`, `/live_chat*`, `/widget*`, and `ogs.google.com` only match embed URLs, with `window.__ctpContentLoaded` guarding direct top-level navigation to an embed URL) while curated subframes still get full `shouldBootstrapFrame` theming.
2. **2 Custom Non-Upstream Adapters (`src/adapters/sites/`)**:
   - Hand-authored, token-first adapters for **Discord** (`discord.ts`, Visual Refresh & legacy tokens) and **GitLab** (`gitlab.ts`, Pajamas `--gl-*` & `--gl-status-*` tokens) supporting all 4 flavors and 14 accents, compiled into lazy `generated/styles/{discord,gitlab}.json` bundles so `content.js` ships 0 bytes of site CSS.
3. **Adaptive Engine v2 (Dynamic `adaptive.js` — `src/content/adaptive-entry.ts`, `adaptive.ts`, `adaptive-color.ts`, `adaptive-css.ts`, Top-Frame Only)**:
   - Delivered via a dedicated dynamic MV3 script (`ctp-adaptive` → `adaptive.js`, `run_at: 'document_start'`, top-frame only) registered only for unadapted hosts (when Auto-theme fallback is enabled) and explicit `Auto-theme` (`mode: 'adaptive'`) site rules — **0 bytes** of Adaptive Engine code are parsed on curated or disabled sites, with on-demand `ENSURE_ADAPTIVE_RUNTIME` injection when switching a curated site to `Auto-theme` live.
   - Two-layer approach: instant semantic stylesheet (Layer A) + incremental generation-tracked DOM color harmonizer (Layer B, `<= 4 ms` per slice).
   - Pure-math CSS Color 4 parsing (`rgb`, `rgba`, `hsl`, `hsla`, `oklch`, `oklab`, `color(srgb | srgb-linear | display-p3)`), monotonic Catppuccin surface elevation (`crust` → `mantle` → `base` → `surface0` → `surface1`), pastel-to-tint conversion, in-place generation rescanning on flavor swaps, revealed-hidden-element re-harmonization, open Shadow DOM support, and strict preservation of media (`<img>`/`<video>`/`<canvas>`/`<picture>`/`<svg>`), CSS gradients, transparent border sides (CSS triangles), and brand CTA buttons.

---

## 2. Offline Compilers & Tokenized Lazy Delivery

### Modular Upstream LESS Compiler (`scripts/compile-userstyles.ts` + `scripts/compiler/*`)
- Orchestrated from the thin CLI entrypoint `scripts/compile-userstyles.ts` across focused single-responsibility modules under `scripts/compiler/`:
  - `types.ts` — shared paths, cache version, manifest & worker IPC contracts.
  - `css-utils.ts` — string-safe CSS minifier, `@-moz-document` unwrapper, `@media (prefers-color-scheme)` tautology folder, and rule utilities.
  - `less-pipeline.ts` — synchronous vendored `lib/` FileManager, offline `external-css/` `@import` inliner, 3-hue accent-invariance detection (`rosewater`, `green`, `blue`), custom adapter compiler (`discord`/`gitlab`), and SHA-256 incremental cache (`.cache/compile-styles.json`, warm rebuilds in `< 0.1 s`).
  - `selector-fold.ts` — strict selector-boundary-safe duplicate dark/light folding (`:root[dark]` + `:root:not([dark])` → `:root:is([dark],:not([dark]))` with identical CSS specificity).
  - `slot-packer.ts` & `lcs-unifier.ts` — fine quoted-string SVG sub-tokenization, Schema v2 backtick `` ` `` slot packing, and rule+declaration-level LCS 4-flavor unification.
  - `shared-pool.ts` — DEFLATE-9-gated bundle-level `shared` SVG & rule-body pool (`bundle.shared` referenced via recursive `` `s<idx>` `` tokens).
  - `codegen.ts` — emits the lean runtime matcher (`src/adapters/generated/upstream-matcher.ts`) and compact UI/background metadata catalog (`src/adapters/generated/upstream-catalog.ts`).
  - `verify.ts` — parallel verifier covering **every single one of the 130/130 bundles**: **390/390** OLED exactness checks across all 130 bundles × 3 dark flavors, **0** third-party external URLs across all 130 bundles × 4 flavors (auditing `url()`, `image-set()`, `-webkit-image-set()`, `image()`, `src()`, and `@import` against an explicit first-party per-bundle allowlist: `instagram`, `jisho`, `npm`, `quizlet`), plus **878/878** fresh `less.render()` + custom byte-for-byte checks (all 56 flavor×accent combinations on flagship & custom bundles, multi-accent combinations on secondary flagship bundles, and representative light/dark combinations across every remaining bundle).
- Emits **130 Schema v2** unified 4-flavor bundles (`generated/styles/<slug>.json`, `~4.2 MiB` raw / `~0.9 MiB` DEFLATE-9 zipped). Runtime instantiation (`instantiateStyleBundle()` in `src/shared/style-template.ts`) uses `WeakMap`-cached slot-level OLED deepening (`~0.03–0.3 ms`).

### Web File Explorer Icons Compiler (`scripts/compile-file-icons.ts`)
- Compiles all **656** CSS-variable SVGs and **2,372** file/folder/extension/language associations vendored from [`catppuccin/vscode-icons`](https://github.com/catppuccin/vscode-icons) (v1.26.0, pinned by [`catppuccin/web-file-explorer-icons`](https://github.com/catppuccin/web-file-explorer-icons) v1.7.1) into a compact **Schema v2** pack at `generated/icons/file-explorer-icons.json` (`~387 KiB` raw / `~92 KiB` zipped) with stripped `16×16` `<svg>` wrappers, hoisted `<g>` tags, `~0`–`~f` 16-color tokens, and lazily expanded inverted association maps.
- All 4 flavors share one tokenized SVG set; `renderFileIconSvg()` / `renderPackFileIconSvg()` resolves tokens to exact active-flavor hexes (or `@text` for monochrome mode) before encoding CSP-safe `data:image/svg+xml,...` URIs.
- **0 bytes** of SVG data or File Explorer Icon provider code are bundled in `content.js` — `FileExplorerIconsEngine` lives in a dedicated dynamic MV3 script (`file-icons.js`) registered only for enabled git platforms and `customDomains`.

### Modular Background Delivery, Shared Storage & Privacy (`src/background/*`, `src/shared/*`)
- **Background worker (`src/background/*`)** — split into focused modules (`index.ts`, `state.ts`, `style-cache.ts`, `warm-cache.ts`, `script-sync.ts`, `csp-fallback.ts`, `message-router.ts`, plus test seam `testing.ts`):
  - `style-cache.ts` serves `GET_STYLE_CSS` with a 24-entry bundle LRU cache, a 16-entry cross-URL rendered-CSS LRU cache, in-flight fetch deduplication, and strict dotted-ID path-traversal validation (`isSafeStyleId()`).
  - `warm-cache.ts` manages the serialized 12-entry LRU warm CSS cache strictly inside `TRUSTED_CONTEXTS`-only `storage.session` (never exposing `storage.session` to untrusted content scripts), preventing cross-origin cache reads/poisoning and cross-tab index read-modify-write races.
  - `script-sync.ts` synchronizes dynamic MV3 scripts (`ctp-prepaint`, `ctp-adaptive`, `ctp-file-icons`, and `ctp-curated-frames` scoped exclusively to dedicated curated iframe host/path patterns — `viewscreen.githubusercontent.com`, `notebooks.githubusercontent.com`, `ogs.google.com`, YouTube `/embed/*` & `/live_chat*`, MDN `interactive-examples.mdn.mozilla.net`, Twitch `discuss.dev.twitch.com/embed/topics*`, Discord `/widget*`, and Spotify `/embed/*` — with zero double-evaluation on ordinary top-level pages, since dedicated iframe patterns like `/embed/*`, `/live_chat*`, `/widget*`, and `ogs.google.com` only match embed URLs and `window.__ctpContentLoaded` guards direct top-level navigation to an embed URL) atomically via `scripting.updateContentScripts()` when already registered (omitting empty `excludeMatches` for Firefox MV3 compatibility and preserving enabled subdomains under disabled parent domains), plus live `scripting.executeScript` activation on install/update, Firefox `permissions.onAdded` host-permission grant, and open git tabs.
  - `message-router.ts` validates every runtime message payload (`isExtMessage()`) and enforces fail-closed own-extension sender verification (`sender.id` + `sender.url` matching own extension origin, and own `sender.tab.url` when `sender.tab` is populated — permitting both the Popup and own-extension `options.html` tabs under `options_ui.open_in_tab: true`, while strictly rejecting web content scripts, missing-URL senders, external pages, and foreign extensions). Content scripts are restricted to read-only style/settings/icon queries, origin-bound `GET_WARM_CACHE`/`SET_WARM_CACHE`/`CLEAR_WARM_CACHE` (origin derived exclusively from `sender.url`/`sender.tab.url`), on-demand `ENSURE_ADAPTIVE_RUNTIME` injection, and own-frame CSP fallback capped at 2 MiB.
- **Shared settings, queues & sanitization (`src/shared/storage.ts`, `src/shared/css-sanitize.ts`, `src/shared/serial-queue.ts`)**: serializes async storage/background operations via shared `createSerialQueue()`, skips no-op writes, commits cache only after `storage.local.set()` resolves, strips remote `@import` rules (including `data:`/`blob:`, CSS backslash-escape, and escaped-newline line-continuation obfuscation) and remote `url(https?://...)`/`url(//...)` references with UTF-8 byte-length (`TextEncoder`) codepoint-safe custom CSS capping, and validates RFC 1035 / IDN hostnames.
- **Packaging, CI & anti-fingerprinting**: `styles/*`, `icons-pack/*`, and `prepaint/*` are **never** declared in `web_accessible_resources` (preventing extension fingerprinting), packaged `.zip`/`.xpi` archives include root and upstream MIT license notices under `licenses/`, `scripts/build.ts` enforces strict per-entry raw bundle budgets across all 6 entrypoints (`background.js`, `content.js`, `adaptive.js`, `file-icons.js`, `popup.js`, `options.js`) with manifest-derived esbuild targets (`chrome121` / `firefox140`), and CI validates Node `22`/`24`, `npm run test:coverage` v8 thresholds, pinned Mozilla `web-ext@8.10.0 lint`, Chrome for Testing (`121` + `stable`, `e2e-extension.ts`), and pinned Firefox BiDi (`140.0esr` + `latest`, `e2e-firefox.ts`) E2E suites.

---

## 3. Four-Layer Zero-Flash Pipeline

To eliminate unstyled paint flashes during link navigation and SPA transitions while keeping zero footprint in host page storage:

1. **Native MV3 Pre-Paint CSS (`src/shared/prepaint.ts`, `dist/<target>/prepaint/*.css`)**:
   - Build emits 38 tiny static CSS files covering all 4 flavors, 3 OLED dark variants, and all `auto-<light>-<dark>` (+ OLED) `prefers-color-scheme` pairs.
   - `syncPrepaintContentScript()` registers/updates the active file at `document_start`, scoped to all HTTP(S) sites when Auto-theme fallback is ON or strictly to enabled curated/rule hosts when OFF, with subdomain-safe `excludeMatches`.
2. **Trusted-Context Session Warm-Cache (`src/background/warm-cache.ts`, `src/content/fast-cache.ts`)**:
   - `storage.session` remains strictly `TRUSTED_CONTEXTS` only; `src/background/warm-cache.ts` persists serialized LRU warm rendered CSS keyed by origin + dynamic path bucket + extension version + adaptive flags (**0 bytes** written to host `localStorage` or `sessionStorage`, invisible to page scripts and cleared on browser close).
   - `src/content/fast-cache.ts` queries and updates warm CSS solely via origin-bound `GET_WARM_CACHE` / `SET_WARM_CACHE` background messages whose origin is derived exclusively from `sender.url` / `sender.tab.url` (zero cross-origin exposure, zero cross-tab index races), skipping bundle instantiation on warm visits while cold visits are shielded by `prepaint/*.css` + `data-ctp-pending="1"` (capped by a strict 150 ms failsafe timer).
3. **0 ms Microtask Style-Order Guard & SPA Recovery (`src/content/injector.ts`, `src/content/observer.ts`, `src/content/curated-loader.ts`)**:
   - Re-orders or re-mounts `#ctp-ext-style` synchronously inside the `MutationObserver` microtask (zero debounce lag), re-attaches detached observers after GitHub Turbo `<body>` swaps, short-circuits `GET_STYLE_CSS` on same-section SPA route changes (listening to Navigation API `navigatesuccess`, `hashchange`, `popstate`, `turbo:*`, and `yt-navigate-*`), and re-syncs authoritative settings on bfcache `pageshow (persisted)` without using bfcache-blocking `beforeunload`.
   - Uses `<style>` injection (avoiding Firefox Xray `adoptedStyleSheets` failures) with automatic `scripting.insertCSS` / `scripting.removeCSS` fallback on strict-CSP pages.
4. **Bounded Above-the-Fold Adaptive Pass (Dynamic `adaptive.js` — `src/content/adaptive-entry.ts`, `src/content/adaptive.ts`)**:
   - Registered via dynamic MV3 `ctp-adaptive` (`document_start`, top-frame only; 0 bytes parsed on curated/disabled sites, with `ENSURE_ADAPTIVE_RUNTIME` on-demand injection for live curated → Auto-theme switches) and runs one bounded synchronous slice (`<= 4 ms`) on initial start/DOMContentLoaded covering visible viewport elements before deferring remaining nodes to `requestIdleCallback`.

---

## 4. Web File Explorer Icons (`src/content/file-explorer-icons.ts`, `src/content/file-icons-entry.ts`, `src/content/file-icons/*`)

- Enabled by default across all **7 built-in git platforms** (**GitHub**, **GitLab**, **Gitea**, **Forgejo / Codeberg**, **Bitbucket**, **Tangled**, **SourceHut**) with one-click **Enable All** / **Disable All**, per-platform switches, and user-configured **self-hosted domains** (`customDomains`) in Settings.
- Delivered via a dedicated dynamic MV3 script (`ctp-file-icons` → `file-icons.js`, `run_at: 'document_end'`, top-frame only) registered strictly on enabled git hosts + `customDomains`, communicating with `content.js` through an isolated-world bridge (`window.__ctpFileIconsRuntime`) so `content.js` stays lean across 99.5% of the web.
- Non-destructive SPA-safe design: never inserts or deletes child DOM nodes; tags matched rows with `data-catppuccin-file-explorer-icons`, coalesces `MutationObserver` mutations into rAF-scheduled incremental scans without synchronous `querySelectorAll` microtask churn, recovers automatically across Turbo `<body>` swaps, and injects minimal CSS via incremental `sheet.insertRule()` only for icons present on the current page (`usedIcons`).

---

## 5. Project Layout

```text
LICENSE                                # Root MIT license
PRIVACY.md                             # Zero-telemetry / extension-private storage privacy policy
CONTRIBUTING.md                        # Contributor & verification workflow guide
manifests/
  base.json                            # Shared MV3 permissions, top-frame content_scripts (document_start, all_frames: false), UI, commands
  chrome.json                          # Chrome MV3 service_worker overlay (Chrome 121+)
  firefox.json                         # Firefox MV3 background.scripts + gecko & AMO data_collection_permissions (Firefox 140+ ESR)
vendor/
  catppuccin-userstyles/               # Offline vendored upstream lib/, 127 working styles, 64 external syntax CSS files, MIT LICENSE
  catppuccin-file-explorer-icons/      # Offline vendored 656 CSS-var SVGs, 2,372 associations, upstream MIT licenses
generated/                             # Gitignored build artifacts (compiled offline from vendor/)
  styles/                              # 130 Schema v2 compiled tokenized style bundles (*.json)
  icons/                               # Schema v2 compiled file-explorer-icons.json pack
public/icons/                          # Crisp SVG + RGBA PNG extension icons (16, 32, 48, 128 px)
scripts/
  compile-userstyles.ts                # Thin CLI + parallel worker pool orchestrating scripts/compiler/*
  compiler/                            # Modular LESS compiler (types, css-utils, selector-fold, shared-pool, slot-packer, lcs-unifier, less-pipeline, codegen, verify)
  compile-file-icons.ts                # Offline 656-SVG & 2,372-association Schema v2 pack compiler & --verify
  build.ts                             # Parallel Chrome & Firefox esbuild bundler (manifest-derived targets + 6 per-entry budgets), UI HTML/CSS minifier, prepaint/asset/licenses emitter & pure-Node ZIP packager
  lint.ts                              # Zero-dependency offline TypeScript-AST, CSP & MV3 security/privacy static linter
  generate-icons.ts                    # Reproducible supersampled PNG + SVG extension icon generator
src/
  shared/                              # Palette, contracts, defaults, browser types & API (storage.session, host permissions), serial-queue, storage-light, serialized storage, css-sanitize, messaging-content, validated messaging, style-template, file-icons, file-icons-meta, prepaint, warm-cache-utils
  background/                          # Modular MV3 background (index, state, style-cache, warm-cache, script-sync, tab-injection, tab-titles, csp-fallback, message-router, testing)
  adapters/                            # 130-entry catalog (upstream-catalog.ts), lean matcher (matcher.ts + upstream-matcher.ts), Discord & GitLab sources
  content/                             # Origin-bound fast-cache client, engine-resolution, theme-runners, curated-loader, injector, base-css, observer, media-query, runtime-liveness, runtime-slots, diagnostics, testing, adaptive-bridge, file-icons-bridge, dynamic adaptive-entry & modular adaptive engine (adaptive, adaptive-color, adaptive-css, adaptive-dom, adaptive-shadow, adaptive-mutations), dynamic file-icons-entry & file-explorer-icons (+ file-icons/{dom-helpers,mutation-hints,mutation-scheduler,providers,styles})
  ui/                                  # Modular live-themed Popup (popup/{popup,state,preview-mock}, WAI-ARIA, Firefox permission banner), 4-view Options dashboard (options, state, view-{theme,websites,icons,advanced}), and shared UI theme/DOM/optimistic-store modules (shared/{theme.css,ui-theme,dom-helpers,optimistic-store})
tests/                                 # Focused Vitest suites (background-{routing,warm-cache,csp-fallback,script-sync}, injector, adaptive, content-controller, ui-{popup,options,contrast}, adapters, file-explorer-icons, manifest, palette, storage, upstream-fidelity, zero-flash + helpers/), performance audit (perf-audit.ts), shared CDP helpers (cdp-helpers.ts), real-extension Chromium CDP E2E (e2e-extension.ts), Firefox BiDi E2E (e2e-firefox.ts), and visual suites (visual-verify.ts)
vitest.config.ts                       # Vitest runner & v8 coverage threshold configuration (`npm run test:coverage`)
docs/
  architecture.md                      # This technical reference
```

---

## 6. NPM Scripts Reference

| Script | Description |
|---|---|
| `npm run build:all` | Compile all 130 style bundles + 656 file explorer icons + strict Chrome & Firefox MV3 build |
| `npm run compile:styles` | Compile all 130 Schema v2 style bundles offline into `generated/styles/` (SHA-256 incrementally cached) |
| `npm run compile:styles:verify` | Compile and verify every one of the 130/130 bundles (878/878 fresh LESS+custom byte-for-byte checks, 390/390 OLED checks, and 0 third-party external URLs across all 130 bundles × 4 flavors) |
| `npm run compile:icons` | Compile all 656 file explorer icons & 2,372 associations offline into `generated/icons/` |
| `npm run compile:icons:verify` | Compile and audit all 656 SVGs, 2,372 associations, and MIT license files |
| `npm run build` | Production esbuild build for Chrome (`dist/chrome`) and Firefox (`dist/firefox`) |
| `npm run build:dev` | Unminified dev build with linked sourcemaps and standalone preview fixtures |
| `npm run build:chrome` / `build:firefox` | Build a single browser target |
| `npm run build:strict` | Production build that fails if any entrypoint, UI asset, icon pack, or style bundle is missing |
| `npm run package` | Strict production build + packaged `dist/catppuccin-chrome.zip` and `dist/catppuccin-firefox.xpi` (including `licenses/` MIT notices; deterministic for a given Node.js/zlib build) |
| `npm run package:dev` | Unminified dev build with linked sourcemaps (`--dev --zip`) + packaged `dist/catppuccin-chrome.zip` and `dist/catppuccin-firefox.xpi` |
| `npm run icons` | Regenerate extension icons in `public/icons/` |
| `npm run lint` | Offline TypeScript-AST, CSP, and MV3 security/privacy static linter |
| `npm run typecheck` | Strict TypeScript type-check (`tsconfig.src.json` DOM-only + `tsconfig.node.json` scripts/tests) |
| `npm test` / `npm run test:watch` | Run full Vitest suite (`pretest` automatically compiles `generated/` styles/icons and runs `npm run package` on a fresh clone if either `generated/` or `dist/` is missing; 0 ms no-op once built) |
| `npm run test:coverage` | Run full Vitest suite with v8 coverage threshold gate (`vitest.config.ts`, enforced in Node `22`/`24` CI) |
| `npm run audit:perf` | Run zero-flash & runtime performance benchmark suite (`tests/perf-audit.ts`) |
| `npm run audit:visual` | Run headless Chromium screenshot & zero-flash visual verification (`tests/visual-verify.ts`) |
| `npm run e2e:chrome` | Run live unpacked Chromium MV3 end-to-end suite via CDP (`tests/e2e-extension.ts`) |
| `npm run e2e:firefox` | Run live temporary-addon Firefox MV3 end-to-end suite via WebDriver BiDi (`tests/e2e-firefox.ts`) |
| `npm run clean` | Remove `dist/` |
