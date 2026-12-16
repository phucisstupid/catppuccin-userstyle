# Agent Engineering Rules

Rules and invariants for coding agents and automated contributors working in this repository. For full system design, build pipelines, and directory layout, see [docs/architecture.md](docs/architecture.md).

---

## 1. Strict Theme-Only Principle (Primary Rule)

- **Do NOT create new elements — only change the theming.**
- **Never invent UI chrome that the target website does not have by default**:
  - No artificial side highlight bars (e.g., `box-shadow: inset 3px 0 0 ...` or invented `border-left` accent strips on Gmail rows).
  - No extra badges, invented dividers, extra shadows, banners, fabricated pseudo-elements, or layout/spacing redesigns.
- **Only re-theme what already exists**: faithfully remap existing surfaces, backgrounds, typography colors, native borders, native CSS custom properties, and native interactive states (hover, active, selected, focus) to the Catppuccin palette while preserving the site's original structure, spacing, and visual affordances.
- **Never insert, wrap, or delete DOM child elements on target websites**:
  - Keep all page styling non-destructive and SPA-safe for React, Turbo, Polymer, Lit, and Svelte hydration.
  - **Web File Explorer Icons** (`src/content/file-explorer-icons.ts`, enabled by default and configurable in Settings) may only swap existing file/folder icon graphics via non-destructive CSS attributes (`data-catppuccin-file-explorer-icons`) without inserting or removing DOM child nodes.
  - Only managed `<style data-ctp-managed="1">` elements and lightweight `data-ctp-*` attributes are permitted in host documents.

---

## 2. Upstream Fidelity & Cross-Polarity Rules

- **Upstream-First Curated Styles**:
  - Prefer official compiled `catppuccin/userstyles` vendored under `vendor/catppuccin-userstyles/` and compiled offline via `npm run compile:styles`.
  - Patch vendored `.user.less` files surgically **only** where upstream is broken on the live site (e.g., YouTube 2026 `v2_0` tokens or Gmail GM3 selectors), strictly following Section 1.
  - Verify **every single one of the 130/130** compiled bundles via `npm run compile:styles:verify` (all 56 flavor×accent combos on flagship/custom bundles + representative dark/light combos across every remaining bundle = **878/878** fresh LESS+custom byte-for-byte checks, **390/390** OLED exactness checks, and **0** third-party external URLs across all 130 bundles × 4 flavors against an explicit first-party allowlist).
- **All 4 Flavors × 14 Accents × Both Native Polarities**:
  - Every site theme and adaptive rule must render cleanly in **Latte**, **Frappé**, **Macchiato**, and **Mocha** across all **14 accents**, regardless of whether the target site is currently in native Light or native Dark mode.
  - Keep surface hierarchy monotonic (`crust` → `mantle` → `base` → `surface0` → `surface1` → `surface2`) and preserve WCAG AA text contrast.
- **Media & Artwork Preservation**:
  - Never apply blanket color, background, or `filter: invert(...)` overrides to `img`, `picture`, `video`, `canvas`, `iframe`, `embed`, `object`, or arbitrary `svg`/`path` elements.
  - Preserve intentional mid-luminance brand/semantic fills, CSS gradients, and transparent border sides (CSS triangles/carets) unless contrast fails WCAG readability.
- **No Fragile Selectors in Custom Code**:
  - Avoid volatile hashed CSS-in-JS/Tailwind classes in custom adapters (`src/adapters/sites/`) and the Adaptive Engine (`src/content/adaptive.ts`). Prefer stable design tokens, semantic HTML, ARIA roles, and `data-testid` hooks.

---

## 3. Performance, Privacy & Zero-Flash Invariants

- **Keep `content.js` Lean, Private & Least-Privilege**:
  - Lazy-load compiled upstream styles (`styles/*.json`) and the 656-icon pack (`icons-pack/file-explorer-icons.json`) via `src/background/`.
  - Keep `FileExplorerIconsEngine` split in dynamic `file-icons.js` (loaded only on enabled git hosts + `customDomains`) and `AdaptiveHarmonizer` split in dynamic `adaptive.js` (`ctp-adaptive`, loaded only on sites needing Auto-theme or on-demand via `ENSURE_ADAPTIVE_RUNTIME` — 0 bytes parsed on curated/disabled sites), never bundle `ADAPTER_METADATA` or inline site CSS into `content.js`, and stay within strict per-entry raw bundle budgets enforced across all 6 entrypoints (`background.js`, `content.js`, `adaptive.js`, `file-icons.js`, `popup.js`, `options.js`) in `scripts/build.ts`.
  - **Zero Host-Origin Storage Footprint**: NEVER write cached CSS or extension metadata to host `window.localStorage` or `window.sessionStorage`; warm caches MUST stay strictly in `TRUSTED_CONTEXTS`-only extension-private `storage.session` (`src/background/warm-cache.ts`), accessed by content scripts solely via origin-bound `GET_WARM_CACHE` / `SET_WARM_CACHE` background messages (zero cross-origin exposure, zero cross-tab index races, zero host quota impact).
  - Never expose `styles/*`, `icons-pack/*`, or `prepaint/*` in `web_accessible_resources` (prevents extension fingerprinting).
  - Validate every runtime message payload and enforce fail-closed own-extension sender checks (`sender.id` + `sender.url` matching own extension origin, and own `sender.tab.url` when `sender.tab` is populated — permitting both the Popup and own-extension `options.html` tabs under `options_ui.open_in_tab: true`, while rejecting all web content scripts, missing-URL senders, external pages, and foreign extensions) in `src/background/message-router.ts`.
  - Never load external fonts, CDNs, or remote `@import url(https://...)` rules; keep MV3 extension pages free of inline scripts/handlers and `innerHTML` (strict CSP compliance).
- **Preserve the 4-Layer Zero-Flash Pipeline**:
  1. **Native MV3 Pre-Paint CSS & Scoped Dynamic Scripts** (`src/shared/prepaint.ts` + `src/background/script-sync.ts` registering/updating `prepaint/*.css` and `ctp-adaptive` (`adaptive.js`) at `document_start` scoped cleanly to enabled sites & disabled `excludeMatches`, while `manifests/base.json` runs `content.js` top-frame only (`all_frames: false`) and a dynamic `ctp-curated-frames` script targets only dedicated curated iframe host/path patterns — zero double-evaluation on ordinary top-level pages (dedicated iframe patterns like `/embed/*`, `/live_chat*`, `/widget*`, and `ogs.google.com` only match embed URLs, with `window.__ctpContentLoaded` guarding direct top-level navigation to an embed URL) and zero `content.js` evaluation in unrelated ad/embed iframes).
  2. **Trusted-Context Session Warm-Cache** (`src/background/warm-cache.ts` + `src/content/fast-cache.ts` storing serialized LRU warm CSS strictly in `TRUSTED_CONTEXTS`-only `storage.session`, queried/stored via origin-bound `GET_WARM_CACHE` / `SET_WARM_CACHE` messages whose origin is derived exclusively from `sender.url` / `sender.tab.url` — zero cross-origin reads/poisoning, zero cross-tab index races, zero host storage footprint, and a 150 ms `data-ctp-pending="1"` failsafe on cold visits).
  3. **0 ms Microtask Style-Order Guard & SPA Recovery** (`src/content/injector.ts` & `src/content/observer.ts` — zero debounce delay restoring `#ctp-ext-style`, re-attaching detached Turbo `<body>` observers, or syncing on `navigatesuccess` / `hashchange` / `turbo:*` / `yt-navigate-*` / `popstate` / bfcache `pageshow`).
  4. **Bounded Above-the-Fold Adaptive Pass** (dynamic `adaptive.js` via `src/content/adaptive-entry.ts` + `src/content/adaptive.ts`, top-frame only, 0 bytes parsed on curated/disabled sites, `<= 4 ms` per slice, CSS Color 4 / OKLCH aware, in-place generation rescanning, and revealed-hidden-element recovery).
- **Cross-Browser Chrome (121+) & Firefox (140+ ESR) MV3 Compatibility**:
  - Do not rely on `document.adoptedStyleSheets` in content scripts (fails under Firefox Xray wrappers); use `<style>` injection + `scripting.insertCSS`/`removeCSS` CSP fallback via the background worker.
  - Omit empty `excludeMatches` arrays when calling `scripting.registerContentScripts` / `updateContentScripts` (Firefox MV3 rejects `excludeMatches: []`), provide a user-gesture `permissions.request` flow for optional Firefox MV3 host permissions (with `permissions.onAdded` open-tab activation), and always invoke native WebExtension API methods on their receiver objects to avoid `Illegal invocation` errors.

---

## 4. Agent Verification Checklist

Run and confirm all checks pass in order before finishing any change:

```bash
npm run lint                  # Static TypeScript, CSP, and MV3 security/privacy checks
npm run typecheck             # 0 TypeScript errors across src/, scripts/, tests/
npm run compile:styles:verify # All 130/130 bundles verified (878/878 fresh LESS+custom byte-for-byte + 390/390 OLED + 0 third-party URLs)
npm run compile:icons:verify  # 656/656 SVGs & 2,372 associations verified
npm run package               # Strict Chrome MV3 (.zip) & Firefox MV3 (.xpi) build with licenses/ & 6 per-entry budgets
npm test                      # Full Vitest suite (pretest auto-compiles generated/ and packages dist/ on fresh clones)
npm run test:coverage         # Full Vitest suite with v8 coverage threshold gate (enforced in Node 22/24 CI)
```

For visual, MV3 runtime, or site-styling changes, run local headless Chromium visual verification (`npm run audit:visual` / `npx tsx tests/visual-verify.ts`), real unpacked Chromium MV3 E2E (`npm run e2e:chrome` / `npx tsx tests/e2e-extension.ts`), real Firefox MV3 BiDi E2E (`FIREFOX_BIN=/path/to/firefox npx tsx tests/e2e-firefox.ts` / `npm run e2e:firefox`), and pinned Mozilla `npx --yes web-ext@8.10.0 lint --source-dir dist/firefox` for Firefox AMO compliance (all enforced in CI across Node `22`/`24`, Chrome `121` + `stable`, and pinned Firefox `140.0esr` + `latest`), inspecting rendered screenshots to confirm faithful, theme-only Catppuccin styling with zero invented elements and zero regressions. Note: branded Google Chrome 137+ removed `--load-extension`, so local `tests/e2e-extension.ts` (and `tests/visual-verify.ts`, via `tests/cdp-helpers.ts`) require **Chrome for Testing** or **Playwright Chromium** (auto-detected if installed, or set `CHROME_BIN=/path/to/chrome-for-testing`); `tests/e2e-firefox.ts` auto-detects local Firefox or honors `FIREFOX_BIN=/path/to/firefox`.
