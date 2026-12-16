/**
 * Options View 1: Theme
 *
 * Live theme preview card, global enable switch, 4-flavor radiogroup,
 * Match system appearance pairing, 14-accent radiogroup, and display toggles.
 */

import {
  ACCENT_IDS,
  FLAVOR_IDS,
  PALETTES,
} from '../../shared/palette';
import type { AccentId, FlavorId } from '../../shared/types';
import {
  applySettingsTheme,
  computeAccessibleAccentFg,
  resolveUiFlavor,
} from '../shared/ui-theme';
import {
  byId,
  createCheckmarkSvg,
  populateFlavorSelect,
  type OptionsStore,
} from './state';

export interface ThemeViewHandle {
  render(): void;
}

export function createThemeView(store: OptionsStore): ThemeViewHandle {
  const { state } = store;

  const optGlobalEnabled = byId<HTMLInputElement>('opt-global-enabled');
  const optFlavorAuto = byId<HTMLSpanElement>('opt-flavor-auto');
  const optFlavorGrid = byId<HTMLDivElement>('opt-flavor-grid');
  const optAutoSystem = byId<HTMLInputElement>('opt-auto-system');
  const rowLightFlavor = byId<HTMLDivElement>('row-light-flavor');
  const rowDarkFlavor = byId<HTMLDivElement>('row-dark-flavor');
  const optLightFlavor = byId<HTMLSelectElement>('opt-light-flavor');
  const optDarkFlavor = byId<HTMLSelectElement>('opt-dark-flavor');
  const optAccentName = byId<HTMLSpanElement>('opt-accent-name');
  const optAccentGrid = byId<HTMLDivElement>('opt-accent-grid');
  const optOledCrust = byId<HTMLInputElement>('opt-oled-crust');
  const oledHint = byId<HTMLSpanElement>('oled-hint');
  const optCustomScrollbars = byId<HTMLInputElement>('opt-custom-scrollbars');
  const optCustomSelection = byId<HTMLInputElement>('opt-custom-selection');

  const previewDemoLink = byId<HTMLAnchorElement>('preview-demo-link');
  const previewSelectionSample = byId<HTMLSpanElement>('preview-selection-sample');
  const previewPrimaryBtn = byId<HTMLButtonElement>('preview-primary-btn');
  const previewSecondaryBtn = byId<HTMLButtonElement>('preview-secondary-btn');
  const previewCodeFlavor = byId<HTMLSpanElement>('preview-code-flavor');
  const previewCodeAccent = byId<HTMLSpanElement>('preview-code-accent');
  const previewCodeOled = byId<HTMLSpanElement>('preview-code-oled');

  populateFlavorSelect(optLightFlavor, false);
  populateFlavorSelect(optDarkFlavor, false);

  // Build 4-Option Flavor Segmented Control once
  const flavorButtons = new Map<FlavorId, HTMLButtonElement>();
  const flavorButtonList: HTMLButtonElement[] = [];

  for (const flavorId of FLAVOR_IDS) {
    const palette = PALETTES[flavorId];
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'flavor-seg-btn';
    btn.setAttribute('role', 'radio');
    btn.dataset.flavor = flavorId;
    btn.setAttribute('aria-checked', 'false');
    btn.tabIndex = -1;

    const dot = document.createElement('span');
    dot.className = 'flavor-seg-dot';
    dot.style.backgroundColor = palette.colors.base.hex;
    dot.setAttribute('aria-hidden', 'true');

    const label = document.createElement('span');
    label.textContent = palette.name;

    btn.appendChild(dot);
    btn.appendChild(label);
    optFlavorGrid.appendChild(btn);
    flavorButtons.set(flavorId, btn);
    flavorButtonList.push(btn);
  }

  // Build 14 Accent Dots once
  const accentButtons = new Map<AccentId, HTMLButtonElement>();
  const accentButtonList: HTMLButtonElement[] = [];

  for (const accentId of ACCENT_IDS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'accent-dot';
    btn.setAttribute('role', 'radio');
    btn.dataset.accent = accentId;
    btn.setAttribute('aria-checked', 'false');
    btn.tabIndex = -1;
    btn.appendChild(createCheckmarkSvg());
    optAccentGrid.appendChild(btn);
    accentButtons.set(accentId, btn);
    accentButtonList.push(btn);
  }

  let lastSwatchFlavor: FlavorId | null = null;

  function render(): void {
    const themeState = applySettingsTheme(state.settings, state.prefersDark);
    const activeFlavor = themeState.flavor;
    const palette = themeState.palette;
    const accentDef = palette.colors[state.settings.accent];

    optGlobalEnabled.checked = state.settings.globalEnabled;
    optAutoSystem.checked = state.settings.autoSystemTheme;
    optFlavorAuto.hidden = !state.settings.autoSystemTheme;
    rowLightFlavor.hidden = !state.settings.autoSystemTheme;
    rowDarkFlavor.hidden = !state.settings.autoSystemTheme;
    optLightFlavor.value = state.settings.lightFlavor;
    optDarkFlavor.value = state.settings.darkFlavor;

    for (const flavorId of FLAVOR_IDS) {
      const btn = flavorButtons.get(flavorId);
      if (!btn) continue;
      const isActive = flavorId === activeFlavor;
      btn.classList.toggle('is-active', isActive);
      btn.setAttribute('aria-checked', String(isActive));
      btn.tabIndex = isActive ? 0 : -1;
      btn.title = state.settings.autoSystemTheme
        ? `${PALETTES[flavorId].name} (click to switch off system matching)`
        : PALETTES[flavorId].name;
    }

    optAccentName.textContent = accentDef.name;
    const flavorChanged = lastSwatchFlavor !== activeFlavor;
    lastSwatchFlavor = activeFlavor;
    for (const accentId of ACCENT_IDS) {
      const btn = accentButtons.get(accentId);
      if (!btn) continue;
      const isActive = accentId === state.settings.accent;
      if (flavorChanged) {
        const colorDef = palette.colors[accentId];
        btn.style.setProperty('--swatch-color', colorDef.hex);
        btn.style.color = computeAccessibleAccentFg(palette, accentId);
        btn.setAttribute('aria-label', colorDef.name);
        btn.title = colorDef.name;
      }
      btn.classList.toggle('is-active', isActive);
      btn.setAttribute('aria-checked', String(isActive));
      btn.tabIndex = isActive ? 0 : -1;
    }

    optOledCrust.checked = state.settings.oledCrust;
    oledHint.hidden = palette.dark;
    optCustomScrollbars.checked = state.settings.customScrollbars;
    optCustomSelection.checked = state.settings.customSelection;

    previewSelectionSample.classList.toggle(
      'is-plain',
      !state.settings.customSelection,
    );
    previewCodeFlavor.textContent = `'${activeFlavor}'`;
    previewCodeAccent.textContent = `'${state.settings.accent}'`;
    previewCodeOled.textContent = String(themeState.oledCrust);
  }

  // Event wiring
  optGlobalEnabled.addEventListener('change', () => {
    void store.commitPatch({ globalEnabled: optGlobalEnabled.checked });
  });

  for (const [flavorId, btn] of flavorButtons) {
    btn.addEventListener('click', () => {
      void store.commitPatch({ flavor: flavorId, autoSystemTheme: false });
    });
  }

  optFlavorGrid.addEventListener('keydown', (e) => {
    const idx = flavorButtonList.indexOf(e.target as HTMLButtonElement);
    if (idx === -1) return;
    let nextIdx = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextIdx = (idx + 1) % flavorButtonList.length;
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIdx = (idx - 1 + flavorButtonList.length) % flavorButtonList.length;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = flavorButtonList.length - 1;
    }
    if (nextIdx === -1) return;
    e.preventDefault();
    const target = flavorButtonList[nextIdx]!;
    const flavorId = target.dataset.flavor as FlavorId;
    target.focus();
    store.commitPatchDebounced({ flavor: flavorId, autoSystemTheme: false });
  });

  optAutoSystem.addEventListener('change', () => {
    void store.commitPatch({ autoSystemTheme: optAutoSystem.checked });
  });

  optLightFlavor.addEventListener('change', () => {
    void store.commitPatch({ lightFlavor: optLightFlavor.value as FlavorId });
  });

  optDarkFlavor.addEventListener('change', () => {
    void store.commitPatch({ darkFlavor: optDarkFlavor.value as FlavorId });
  });

  for (const [accentId, btn] of accentButtons) {
    btn.addEventListener('click', () => {
      void store.commitPatch({ accent: accentId });
    });
  }

  optAccentGrid.addEventListener('keydown', (e) => {
    const idx = accentButtonList.indexOf(e.target as HTMLButtonElement);
    if (idx === -1) return;
    let nextIdx = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextIdx = (idx + 1) % accentButtonList.length;
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIdx = (idx - 1 + accentButtonList.length) % accentButtonList.length;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = accentButtonList.length - 1;
    }
    if (nextIdx === -1) return;
    e.preventDefault();
    const target = accentButtonList[nextIdx]!;
    const accentId = target.dataset.accent as AccentId;
    target.focus();
    store.commitPatchDebounced({ accent: accentId });
  });

  optOledCrust.addEventListener('change', () => {
    void store.commitPatch({ oledCrust: optOledCrust.checked });
  });

  optCustomScrollbars.addEventListener('change', () => {
    void store.commitPatch({ customScrollbars: optCustomScrollbars.checked });
  });

  optCustomSelection.addEventListener('change', () => {
    void store.commitPatch({ customSelection: optCustomSelection.checked });
  });

  previewDemoLink.addEventListener('click', (e) => {
    e.preventDefault();
  });

  previewPrimaryBtn.addEventListener('click', () => {
    const flavorName =
      PALETTES[resolveUiFlavor(state.settings, state.prefersDark)].name;
    const accentName = PALETTES.mocha.colors[state.settings.accent].name;
    store.showToast(`${flavorName} · ${accentName}`, 'info');
  });

  previewSecondaryBtn.addEventListener('click', () => {
    const nextIdx =
      (ACCENT_IDS.indexOf(state.settings.accent) + 1) % ACCENT_IDS.length;
    void store.commitPatch({ accent: ACCENT_IDS[nextIdx]! });
  });

  return { render };
}
