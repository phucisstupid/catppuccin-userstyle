# Catppuccin Web Theme

Soothing pastel **Catppuccin** themes for Chrome and Firefox (Manifest V3) — fast, zero-flash, private, and faithful to every website's native layout.

## Features

- **All 4 Flavors & 14 Accents**: **Latte**, **Frappé**, **Macchiato**, and **Mocha** with optional **Pure black background (OLED)** mode and automatic system light/dark switching.
- **129 Curated Websites**: Powered by official [`catppuccin/userstyles`](https://github.com/catppuccin/userstyles) (including live YouTube, Gmail, Twitter/X, DuckDuckGo, Google Gemini, Spotify Web, ListenBrainz, Google Drive, and Ollama fixes) plus custom **Discord** and **GitLab** themes and a **7TV** Twitch overlay.
- **Universal Auto-Theme Fallback**: Cleanly themes any other website (including modern Tailwind v4 / CSS Color 4 OKLCH palettes) while preserving images, videos, canvases, SVGs, and gradients.
- **656 Web File Explorer Icons**: Flavor-synced Catppuccin file & folder icons from [`catppuccin/web-file-explorer-icons`](https://github.com/catppuccin/web-file-explorer-icons) enabled by default across GitHub, GitLab, Gitea, Codeberg/Forgejo, Bitbucket, Tangled, SourceHut, and self-hosted Git domains (customizable or toggleable in Settings).
- **Zero-Flash, Private & Per-Site Controls**: Native `document_start` pre-paint CSS + trusted extension-private session cache (zero bytes written to host `localStorage`/`sessionStorage`), per-domain rules, custom CSS, JSON backup import/export, and `Alt+Shift+C` (`Option+Shift+C` on macOS) quick toggle.

## Build from Source

Requires **Node.js 20+**. Builds and `.zip`/`.xpi` packaging run 100% offline and cross-platform (macOS, Linux, Windows) after `npm install`:

```bash
npm install
npm run build:all   # Compiles styles + file icons and builds dist/chrome & dist/firefox
```

To package distributable archives (`dist/catppuccin-chrome.zip` and `dist/catppuccin-firefox.xpi`):

```bash
npm run package
```

## Install Locally

### Chrome / Brave / Edge / Arc / Vivaldi (Chrome 121+)
1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select `dist/chrome`.

### Firefox (Firefox 140+ ESR)
1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…** and select `dist/firefox/manifest.json`.
3. When prompted (or via the **Grant access** banner in the popup/settings), allow website access so themes can apply automatically across tabs.

## Usage

- **Toolbar Popup**: Switch flavors and accents live, toggle theming globally or for the current site with the site switch, and choose between `Auto`, `Built-in`, and `Auto-theme` modes.
- **Keyboard Shortcut**: Press **`Alt+Shift+C`** (`Option+Shift+C` on macOS) by default to toggle theming on the current website; the popup and settings UI dynamically reflect custom browser shortcut remappings (`commands.getAll()`).
- **Settings Dashboard**: Click **Settings** in the popup to manage all 4 views:
  - **Theme**: Flavor, accent, system appearance pairing, OLED black background, custom scrollbars, and text selection highlight.
  - **Websites**: Per-domain custom rules/CSS and switches for all 129 curated websites.
  - **File Icons**: Master toggle, **Enable All / Disable All**, monochrome mode, specific folder icons, per-platform switches, and self-hosted Git domains.
  - **Advanced**: Auto-theme fallback controls, JSON settings backup import/export, and reset.

## Troubleshooting

- **Themes not applying on Firefox**: Firefox Manifest V3 treats host permissions as optional. Open the extension popup or Settings and click **Grant access** (or enable site access under `about:addons` → Permissions).
- **Browser internal pages (`chrome://`, `about:`, Web Store / AMO)**: Browsers forbid extensions from styling privileged internal pages and extension stores.
- **Specific site looks off or has a custom layout**: Open the popup to toggle theming off for that site or switch between `Auto`, `Built-in`, and `Auto-theme`, or add a per-site override in **Settings → Websites**.
- **File icons missing on a self-hosted Git instance**: Add your domain under **Settings → File Icons → Self-hosted domains**.

## Documentation & Policies

- [Architecture & Technical Reference](docs/architecture.md) — theming pipeline, offline compilers, zero-flash design, directory layout, and npm scripts.
- [Agent Engineering Rules](AGENTS.md) — strict theme-only rules and verification checklist for contributors and coding agents.
- [Contributing Guide](CONTRIBUTING.md) — development setup, linting, testing, and pull request workflow.
- [Privacy Policy](PRIVACY.md) — zero telemetry, zero remote network fetches, and extension-private storage guarantees.

## Credits & Licenses

- Licensed under the [MIT License](LICENSE).
- Official palette and vendored userstyles from [`catppuccin/userstyles`](https://github.com/catppuccin/userstyles) (MIT License; preserved in [`vendor/catppuccin-userstyles/LICENSE`](vendor/catppuccin-userstyles/LICENSE)).
- File explorer icon selectors and 656 SVG icons from [`catppuccin/web-file-explorer-icons`](https://github.com/catppuccin/web-file-explorer-icons) (v1.7.1, MIT) and [`catppuccin/vscode-icons`](https://github.com/catppuccin/vscode-icons) (v1.26.0, MIT). Full license texts are preserved in `vendor/catppuccin-file-explorer-icons/`.
