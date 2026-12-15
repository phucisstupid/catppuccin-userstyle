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
  - Maintain **100.000% byte-for-byte LESS fidelity** verified via `npm run compile:styles:verify`.
- **All 4 Flavors × 14 Accents × Both Native Polarities**:
  - Every site theme and adaptive rule must render cleanly in **Latte**, **Frappé**, **Macchiato**, and **Mocha** across all **14 accents**, regardless of whether the target site is currently in native Light or native Dark mode.
  - Keep surface hierarchy monotonic (`crust` → `mantle` → `base` → `surface0` → `surface1` → `surface2`) and preserve WCAG AA text contrast.
- **Media & Artwork Preservation**:
  - Never apply blanket color, background, or `filter: invert(...)` overrides to `img`, `picture`, `video`, `canvas`, `iframe`, `embed`, `object`, or arbitrary `svg`/`path` elements.
  - Preserve intentional mid-luminance brand and semantic fills unless contrast fails WCAG readability.
- **No Fragile Selectors in Custom Code**:
  - Avoid volatile hashed CSS-in-JS/Tailwind classes in custom adapters (`src/adapters/sites/`) and the Adaptive Engine (`src/content/adaptive.ts`). Prefer stable design tokens, semantic HTML, ARIA roles, and `data-testid` hooks.

---

## 3. Performance, Privacy & Zero-Flash Invariants

- **Keep `content.js` Lean & Private**:
  - Lazy-load compiled upstream styles (`styles/*.json`) and the 656-icon pack (`icons-pack/file-explorer-icons.json`) via `src/background/index.ts`.
  - Never expose `styles/*`, `icons-pack/*`, or `prepaint/*` in `web_accessible_resources` (prevents extension fingerprinting).
  - Never load external fonts, CDNs, or remote `@import url(https://...)` rules; keep MV3 extension pages free of inline scripts/handlers (strict CSP compliance).
- **Preserve the 4-Layer Zero-Flash Pipeline**:
  1. **Native MV3 Pre-Paint CSS** (`src/shared/prepaint.ts` + `syncPrepaintContentScript` registering `prepaint/*.css` at `document_start` with disabled-site `excludeMatches`).
  2. **0.1 ms Synchronous Origin Fast-Cache** (`src/content/fast-cache.ts` mounting full cached CSS or `data-ctp-disabled="1"` before `loadSettings()` resolves, with a 150 ms `data-ctp-pending="1"` failsafe on cold visits).
  3. **0 ms Microtask Style-Order Guard & SPA Recovery** (`src/content/injector.ts` & `src/content/observer.ts` — no debounce delay restoring `#ctp-ext-style` or handling `turbo:*` / `yt-navigate-*` / `popstate`).
  4. **Synchronous Above-the-Fold Adaptive Pass** (`src/content/adaptive.ts`, top-frame only, `<= 4 ms` per slice).
- **Cross-Browser Chrome & Firefox MV3 Compatibility**:
  - Do not rely on `document.adoptedStyleSheets` in content scripts (fails under Firefox Xray wrappers); use `<style>` injection + `scripting.insertCSS`/`removeCSS` CSP fallback via the background worker.

---

## 4. Agent Verification Checklist

Run and confirm all checks pass before finishing any change:

```bash
npm run typecheck             # 0 TypeScript errors across src/, scripts/, tests/
npm run compile:styles:verify # 100.000% byte-for-byte LESS fidelity across compiled bundles
npm run compile:icons:verify  # 656/656 SVGs & 2,372 associations verified
npm test                      # Full Vitest unit, integration, manifest & fidelity suite
npm run package               # Strict Chrome MV3 (.zip) & Firefox MV3 (.xpi) build
```

For visual or site-styling changes, run local headless Chromium verification (`npx tsx tests/visual-verify.ts`) and inspect rendered screenshots to confirm faithful, theme-only Catppuccin styling with zero invented elements and zero regressions.
