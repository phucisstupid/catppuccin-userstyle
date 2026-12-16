# Privacy Policy

**Catppuccin Web Theme** is a local-only browser extension for Chrome and Firefox (Manifest V3). It does **not** collect, transmit, sell, or share any personal data, browsing history, or telemetry.

## Summary

- **Zero data collection**: No analytics, crash reporters, telemetry beacons, advertising SDKs, or remote logging.
- **Local-only assets & strict CSS sanitization**: All 130 compiled website themes and all 656 Web File Explorer Icons are bundled offline inside the extension package, and extension code itself makes zero telemetry, analytics, or third-party requests (verified automatically across all 130 compiled bundles × 4 flavors by the offline compiler's zero-third-party-URL gate). User and imported per-site custom CSS automatically strips remote `@import` rules (`http:`, `https:`, `//`, `data:`, `blob:`) and neutralizes remote `url()` references (`http:`, `https:`, `//`) so imported settings cannot trigger external beacons or remote font loads. (Four vendored upstream site stylesheets — `instagram`, `jisho`, `npm`, and `quizlet` — reference first-party assets belonging strictly to those sites only while you are actively browsing them.)
- **Anti-fingerprinting**: Internal extension assets (`styles/*`, `icons-pack/*`, `prepaint/*`) are never exposed in `web_accessible_resources`, and theme caches are never written into host websites' `localStorage` or `sessionStorage`.

## Local Storage Used by the Extension

All data remains strictly inside your browser profile:

1. **`storage.local` (Extension Settings)**: Stores your chosen Catppuccin flavor, accent color, OLED Crust preference, adaptive theming toggles, File Explorer Icons preferences, and per-site rules/custom CSS. You can export, edit, or delete this data at any time from the Settings dashboard.
2. **`storage.session` (Ephemeral Trusted-Context Warm Cache)**: Stores recently rendered CSS for active origins strictly inside trusted-context extension session memory (queried via origin-bound background messages to skip style bundle parsing and instantiation on repeat visits). This cache is invisible to websites and other origins, and is automatically cleared when the browser closes.

## Browser Permissions Explained

- **`storage`**: Persist your theme preferences locally and use extension-private `storage.session` for fast theme re-application.
- **`scripting`**: Register native `document_start` pre-paint CSS, dynamically load `adaptive.js` on adaptive-mode sites and `file-icons.js` only on enabled Git hosts, scope curated iframe scripts, and apply CSS on strict Content Security Policy (CSP) pages where inline `<style>` tags are blocked.
- **`activeTab`**: Read the active tab's hostname when you open the toolbar popup or press the `Alt+Shift+C` shortcut to display status and toggle theming for that site.
- **Host permissions (`http://*/*`, `https://*/*`)**: Required to apply Catppuccin CSS across curated websites and optional adaptive fallback sites. On Firefox MV3, host access can be granted or revoked at any time from the extension UI or Add-ons Manager.

## Firefox AMO Declaration

This extension declares `browser_specific_settings.gecko.data_collection_permissions.required: ["none"]` in its Firefox manifest.

## Contact

If you have privacy or security questions, please open an issue at [github.com/phucisstupid/catppuccin-userstyle/issues](https://github.com/phucisstupid/catppuccin-userstyle/issues).
