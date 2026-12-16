# Contributing to Catppuccin Web Theme

Thank you for contributing! This project prioritizes **strict theme-only fidelity**, **zero-flash performance**, **cross-browser Chrome & Firefox MV3 compatibility**, and **100% offline reproducible builds**.

## Core Principles

Before opening a pull request, please review [AGENTS.md](AGENTS.md) and [docs/architecture.md](docs/architecture.md):

- **Strict Theme-Only Principle**: Only re-theme existing website surfaces, typography, borders, CSS variables, and native interactive states. Never invent UI chrome (artificial side highlight bars, extra badges, banners, or DOM child insertions/deletions).
- **All 4 Flavors × 14 Accents × Both Polarities**: Every site style and adaptive rule must remain legible and balanced across Latte, Frappé, Macchiato, and Mocha regardless of whether the target website is in native Light or Dark mode.
- **Media & Artwork Preservation**: Never apply blanket filters or overrides to `<img>`, `<video>`, `<canvas>`, `<picture>`, `<iframe>`, or arbitrary `<svg>` elements.
- **Privacy & Zero External Network Calls**: Never add remote fonts, CDNs, `@import url(https://...)` rules, `web_accessible_resources` leaks, or host `localStorage` writes.

## Local Development Setup

Requires **Node.js 22+** (CI tests Node `22` and `24`; no external `zip` CLI required — packaging uses a pure-Node ZIP emitter that is deterministic for a given Node.js/zlib build and bundles MIT `licenses/` notices).

```bash
npm ci
npm run build:all   # Compiles styles + icons and builds dist/chrome & dist/firefox
```

For unminified builds with linked sourcemaps:

```bash
npm run build:dev
```

## Verification Checklist

Run the full check suite before submitting a PR (`pretest` automatically compiles `generated/` styles/icons and runs `npm run package` on a fresh clone if either `generated/` or `dist/` is missing, ensuring built manifest/bundle tests validate fresh outputs):

```bash
npm run lint                  # Offline TypeScript-AST, CSP, and MV3 security/privacy linter (`scripts/lint.ts`)
npm run typecheck             # Strict TypeScript check (0 errors)
npm run compile:styles:verify # All 130/130 bundles verified (878/878 fresh LESS+custom + 390/390 OLED + 0 third-party URLs)
npm run compile:icons:verify  # 656/656 SVGs & 2,372 associations verification
npm run package               # Strict Chrome MV3 (.zip) & Firefox MV3 (.xpi) packaging (licenses/ + 6 per-entry budgets)
npm test                      # Full Vitest unit, integration, UI & manifest suite
npm run test:coverage         # Full Vitest suite with v8 coverage threshold gate (enforced in CI)
npx --yes web-ext@8.10.0 lint --source-dir dist/firefox # Mozilla AMO manifest/API/CSP validation (enforced in CI)
```

For visual, site-styling, or MV3 lifecycle changes, also run the real-browser visual & E2E suites (Chromium CDP via `tests/cdp-helpers.ts` and Firefox WebDriver BiDi) and inspect rendered screenshots:

```bash
CHROME_BIN=/path/to/chrome-for-testing npx tsx tests/visual-verify.ts   # or: npm run audit:visual
CHROME_BIN=/path/to/chrome-for-testing npx tsx tests/e2e-extension.ts   # or: npm run e2e:chrome
FIREFOX_BIN=/path/to/firefox npx tsx tests/e2e-firefox.ts               # or: npm run e2e:firefox
```

> **Browser prerequisites**: Branded Google Chrome 137+ removed `--load-extension`, so `tests/e2e-extension.ts` and `tests/visual-verify.ts` require **Chrome for Testing** or **Playwright Chromium** (`tests/cdp-helpers.ts` auto-discovers a local binary if installed, or honors `CHROME_BIN`). For `tests/e2e-firefox.ts`, Firefox 140+ (ESR or latest) is auto-detected locally or configured via `FIREFOX_BIN` (CI validates Node `22`/`24` plus both minimum and latest browser matrices: Chrome `121` + `stable`, and pinned Firefox `140.0esr` + `latest`).

## Upstream Userstyles & Icons

- Upstream userstyles live under `vendor/catppuccin-userstyles/` (MIT License, from [`catppuccin/userstyles`](https://github.com/catppuccin/userstyles)). Prefer submitting general fixes upstream and patching vendored `.user.less` files surgically only when live sites break.
- Web File Explorer Icons are vendored under `vendor/catppuccin-file-explorer-icons/` (MIT License, from [`catppuccin/web-file-explorer-icons`](https://github.com/catppuccin/web-file-explorer-icons) & [`catppuccin/vscode-icons`](https://github.com/catppuccin/vscode-icons)).
