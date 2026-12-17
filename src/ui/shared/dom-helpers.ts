/**
 * Shared CSP-safe DOM helpers for Popup and Options pages:
 * - Checkmark SVG icon builder (zero `innerHTML`)
 * - WAI-ARIA 1D/2D roving-focus keyboard index resolver
 * - Storage fast-paint bootstrap (~1 ms theme paint before Service Worker wake-up)
 */

import { storageLocal } from '../../shared/browser-api';
import { STORAGE_KEY } from '../../shared/defaults';
import type { ExtensionSettings } from '../../shared/types';
import { applySettingsTheme } from './ui-theme';

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Create a declarative checkmark `<svg>` element for selected accent swatches.
 */
export function createCheckmarkSvg(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');

  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M3.4 8.4 L6.5 11.4 L12.6 4.8');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '2.4');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(path);
  return svg;
}

/**
 * Compute the next focused index for a WAI-ARIA roving-tabindex radio group,
 * tablist, or 2D swatch grid. Returns `-1` for unhandled keys.
 */
export function resolveRovingIndex(
  key: string,
  currentIndex: number,
  total: number,
  gridColumns?: number,
): number {
  if (total <= 0 || currentIndex < 0 || currentIndex >= total) {
    return -1;
  }
  if (key === 'Home') {
    return 0;
  }
  if (key === 'End') {
    return total - 1;
  }
  if (gridColumns !== undefined && gridColumns > 0) {
    if (key === 'ArrowRight') return (currentIndex + 1) % total;
    if (key === 'ArrowLeft') return (currentIndex - 1 + total) % total;
    if (key === 'ArrowDown') return (currentIndex + gridColumns) % total;
    if (key === 'ArrowUp') return (currentIndex - gridColumns + total) % total;
    return -1;
  }
  if (key === 'ArrowRight' || key === 'ArrowDown') {
    return (currentIndex + 1) % total;
  }
  if (key === 'ArrowLeft' || key === 'ArrowUp') {
    return (currentIndex - 1 + total) % total;
  }
  return -1;
}

/**
 * Fast-paint persisted Catppuccin flavor/accent directly from `storage.local`
 * (~1 ms, zero Service Worker wake-up wait) while full extension initialization
 * is still in flight.
 */
export function startFastPaintFromStorage(options: {
  readonly coerce: (raw: unknown) => ExtensionSettings;
  readonly getPrefersDark: () => boolean;
  readonly isSettled: () => boolean;
}): Promise<void> {
  return storageLocal
    .get<Record<string, unknown>>(STORAGE_KEY)
    .then((rawMap) => {
      if (!options.isSettled() && rawMap[STORAGE_KEY] !== undefined) {
        applySettingsTheme(
          options.coerce(rawMap[STORAGE_KEY]),
          options.getPrefersDark(),
        );
      }
    })
    .catch(() => {
      // Ignore storage read errors; requestSettings() / loadSettings() handles fallback.
    });
}
