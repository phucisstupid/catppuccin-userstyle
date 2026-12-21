/**
 * Shared Options state store, diff-scoped slice rendering, and lightweight DOM helpers.
 *
 * Composes `createOptimisticSettingsCoordinator` for monotonic optimistic-save
 * sequencing, rollback, and external-storage reconciliation.
 */

import { ADAPTER_METADATA } from '../../adapters/metadata';
import { createDefaultSettings } from '../../shared/defaults';
import {
  cloneFileExplorerIconsConfig,
  FILE_EXPLORER_PROVIDER_IDS,
} from '../../shared/file-icons';
import {
  requestImportSettings,
  requestRemoveSiteRule,
  requestUpdateSettings,
  requestUpsertSiteRule,
} from '../../shared/messaging';
import { FLAVOR_IDS, PALETTES } from '../../shared/palette';
import {
  cloneSettings,
  importSettingsJson,
  loadSettings,
} from '../../shared/storage';
import type {
  AdapterCategory,
  ExtensionSettings,
  FileExplorerIconsConfig,
  FileIconsPack,
  SiteAdapterMetadata,
  SiteRule,
} from '../../shared/types';
import { createCheckmarkSvg } from '../shared/dom-helpers';
import {
  createOptimisticSettingsCoordinator,
  type SettingsWriteResponse,
} from '../shared/optimistic-store';
import { detectSystemPrefersDark, resolveUiFlavor } from '../shared/ui-theme';

export { createCheckmarkSvg };

export type ViewId = 'theme' | 'websites' | 'icons' | 'advanced';

export type ToastVariant = 'success' | 'error' | 'info';

export interface RenderSlices {
  readonly theme: boolean;
  readonly rules: boolean;
  readonly websites: boolean;
  readonly icons: boolean;
  readonly advanced: boolean;
}

export interface OptionsState {
  settings: ExtensionSettings;
  prefersDark: boolean;
  activeView: ViewId;
  adapters: readonly SiteAdapterMetadata[];
  adapterQuery: string;
  adapterCategory: AdapterCategory | 'all' | 'disabled';
  fileIconsPack: FileIconsPack | null;
  editingRuleHost: string | null;
  resetArmed: boolean;
}

export type ImportSettingsOutcome =
  | { readonly ok: true; readonly settings: ExtensionSettings }
  | { readonly ok: false; readonly error: string };

export interface OptionsStore {
  readonly state: OptionsState;
  readonly inExtension: boolean;
  setRenderHandler(handler: (slices: RenderSlices) => void): void;
  syncSettingsAndRender(nextSettings: ExtensionSettings, markConfirmed?: boolean): void;
  applyExternalSettings(nextSettings: ExtensionSettings): void;
  commitPatch(patch: Partial<ExtensionSettings>, replace?: boolean): Promise<boolean>;
  commitPatchDebounced(patch: Partial<ExtensionSettings>, delayMs?: number): void;
  flushPendingPatch(): void;
  commitUpsertSiteRule(
    hostname: string,
    rule: SiteRule,
    previousHostname?: string,
  ): Promise<boolean>;
  commitRemoveSiteRule(hostname: string): Promise<boolean>;
  commitImportSettings(rawJson: string): Promise<ImportSettingsOutcome>;
  showToast(message: string, variant?: ToastVariant): void;
}

const TAB_ALIASES: Readonly<Record<string, ViewId>> = {
  theme: 'theme',
  appearance: 'theme',
  websites: 'websites',
  sites: 'websites',
  icons: 'icons',
  advanced: 'advanced',
  adaptive: 'advanced',
  backup: 'advanced',
};

export const TEXT_ENCODER = new TextEncoder();

export function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Options page missing required element #${id}`);
  }
  return el as T;
}

export function resolveView(raw: string | undefined): ViewId | null {
  if (!raw) return null;
  return TAB_ALIASES[raw.trim().toLowerCase()] ?? null;
}

export function populateFlavorSelect(
  select: HTMLSelectElement,
  includeDefault: boolean,
): void {
  select.textContent = '';
  if (includeDefault) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = 'Default';
    select.appendChild(opt);
  }
  for (const flavorId of FLAVOR_IDS) {
    const opt = document.createElement('option');
    opt.value = flavorId;
    opt.textContent = PALETTES[flavorId].name;
    select.appendChild(opt);
  }
}

export function formatByteCounter(text: string): string {
  const bytes = TEXT_ENCODER.encode(text).byteLength;
  return bytes < 1024
    ? `${bytes} B / 64 KB`
    : `${(bytes / 1024).toFixed(1)} KB / 64 KB`;
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const temp = document.createElement('textarea');
    temp.value = text;
    temp.setAttribute('readonly', 'true');
    temp.style.position = 'fixed';
    temp.style.opacity = '0';
    document.body.appendChild(temp);
    temp.select();
    const ok = document.execCommand('copy');
    temp.remove();
    return ok;
  } catch {
    return false;
  }
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function fileIconsEqual(
  a: FileExplorerIconsConfig,
  b: FileExplorerIconsConfig,
): boolean {
  if (a === b) return true;
  if (
    a.enabled !== b.enabled ||
    a.specificFolders !== b.specificFolders ||
    a.monochrome !== b.monochrome ||
    !stringArraysEqual(a.customDomains, b.customDomains)
  ) {
    return false;
  }
  for (const id of FILE_EXPLORER_PROVIDER_IDS) {
    if (a.providers[id] !== b.providers[id]) return false;
  }
  return true;
}

function siteRulesEqual(
  a: Readonly<Record<string, SiteRule>>,
  b: Readonly<Record<string, SiteRule>>,
): boolean {
  if (a === b) return true;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    const ra = a[key];
    const rb = b[key];
    if (
      !ra ||
      !rb ||
      ra.hostname !== rb.hostname ||
      ra.enabled !== rb.enabled ||
      ra.mode !== rb.mode ||
      ra.flavor !== rb.flavor ||
      ra.accent !== rb.accent ||
      ra.customCss !== rb.customCss
    ) {
      return false;
    }
  }
  return true;
}

function themeSettingsEqual(a: ExtensionSettings, b: ExtensionSettings): boolean {
  return (
    a.globalEnabled === b.globalEnabled &&
    a.flavor === b.flavor &&
    a.autoSystemTheme === b.autoSystemTheme &&
    a.lightFlavor === b.lightFlavor &&
    a.darkFlavor === b.darkFlavor &&
    a.accent === b.accent &&
    a.oledCrust === b.oledCrust &&
    a.customScrollbars === b.customScrollbars &&
    a.customSelection === b.customSelection
  );
}

function advancedSettingsEqual(a: ExtensionSettings, b: ExtensionSettings): boolean {
  return (
    a.adaptiveContrastBoost === b.adaptiveContrastBoost &&
    a.preserveMedia === b.preserveMedia
  );
}

export function createOptionsStore(
  inExtension: boolean,
  isMounted: () => boolean = () => true,
): OptionsStore {
  const state: OptionsState = {
    settings: createDefaultSettings(),
    prefersDark: detectSystemPrefersDark(),
    activeView: 'theme',
    adapters: ADAPTER_METADATA,
    adapterQuery: '',
    adapterCategory: 'all',
    fileIconsPack: null,
    editingRuleHost: null,
    resetArmed: false,
  };

  const toastEl = byId<HTMLDivElement>('options-toast');
  const toastTextEl = byId<HTMLSpanElement>('options-toast-text');
  let toastTimer: number | undefined;
  let toastRafId: number | undefined;

  let renderHandler: ((slices: RenderSlices) => void) | null = null;
  let lastRenderedSettings: ExtensionSettings | null = null;
  let lastRenderedPrefersDark = state.prefersDark;

  function showToast(message: string, variant: ToastVariant = 'info'): void {
    if (toastTimer !== undefined) {
      window.clearTimeout(toastTimer);
      toastTimer = undefined;
    }
    if (toastRafId !== undefined) {
      window.cancelAnimationFrame(toastRafId);
      toastRafId = undefined;
    }

    toastEl.classList.remove(
      'ctp-toast--success',
      'ctp-toast--error',
      'ctp-toast--info',
      'is-visible',
    );
    toastEl.classList.add(`ctp-toast--${variant}`, 'is-visible');

    if (toastTextEl.textContent === message) {
      toastTextEl.textContent = '';
      toastRafId = window.requestAnimationFrame(() => {
        toastRafId = undefined;
        toastTextEl.textContent = message;
      });
    } else {
      toastTextEl.textContent = message;
    }

    toastTimer = window.setTimeout(() => {
      toastTimer = undefined;
      if (toastRafId !== undefined) {
        window.cancelAnimationFrame(toastRafId);
        toastRafId = undefined;
      }
      toastEl.classList.remove('is-visible');
      toastTextEl.textContent = '';
    }, 3000);
  }

  function renderSettingsIfChanged(nextSettings: ExtensionSettings): void {
    const prev = lastRenderedSettings;
    const prevDark = lastRenderedPrefersDark;
    state.settings = nextSettings;

    if (
      prev !== null &&
      prevDark === state.prefersDark &&
      themeSettingsEqual(prev, nextSettings) &&
      prev.adaptiveFallback === nextSettings.adaptiveFallback &&
      stringArraysEqual(prev.disabledAdapters, nextSettings.disabledAdapters) &&
      siteRulesEqual(prev.siteRules, nextSettings.siteRules) &&
      fileIconsEqual(prev.fileExplorerIcons, nextSettings.fileExplorerIcons) &&
      advancedSettingsEqual(prev, nextSettings)
    ) {
      return;
    }

    const theme =
      prev === null ||
      prevDark !== state.prefersDark ||
      !themeSettingsEqual(prev, nextSettings);
    const rules = prev === null || !siteRulesEqual(prev.siteRules, nextSettings.siteRules);
    const websites =
      prev === null ||
      prev.adaptiveFallback !== nextSettings.adaptiveFallback ||
      !stringArraysEqual(prev.disabledAdapters, nextSettings.disabledAdapters);
    const resolvedFlavorChanged =
      prev === null ||
      resolveUiFlavor(prev, prevDark) !== resolveUiFlavor(nextSettings, state.prefersDark);
    const icons =
      prev === null ||
      resolvedFlavorChanged ||
      !fileIconsEqual(prev.fileExplorerIcons, nextSettings.fileExplorerIcons);
    const advanced =
      prev === null || !advancedSettingsEqual(prev, nextSettings);

    lastRenderedSettings = cloneSettings(nextSettings);
    lastRenderedPrefersDark = state.prefersDark;

    renderHandler?.({ theme, rules, websites, icons, advanced });
  }

  const coordinator = createOptimisticSettingsCoordinator({
    inExtension,
    isMounted,
    getCurrentSettings: () => state.settings,
    fallbackLoadSettings: () => loadSettings(),
    onExternalApplied: (nextSettings) => {
      renderSettingsIfChanged(nextSettings);
    },
    onReconciled: (nextSettings) => {
      renderSettingsIfChanged(nextSettings);
    },
    onDrainConfirmed: (confirmed) => {
      renderSettingsIfChanged(confirmed);
    },
  });

  function syncSettingsAndRender(
    nextSettings: ExtensionSettings,
    markConfirmed = false,
  ): void {
    if (markConfirmed) {
      coordinator.clearDebouncedPatch();
    }
    renderSettingsIfChanged(nextSettings);
    if (markConfirmed) {
      coordinator.markConfirmed(nextSettings);
    }
  }

  function applyExternalSettings(nextSettings: ExtensionSettings): void {
    coordinator.applyExternalSettings(nextSettings);
  }

  async function commitOptimisticWrite(
    optimistic: ExtensionSettings,
    execute: () => Promise<SettingsWriteResponse>,
  ): Promise<boolean> {
    return coordinator.runWrite({
      optimistic,
      applyOptimisticBeforeAwait: true,
      execute,
      onOfflineApply: (next) => {
        renderSettingsIfChanged(next);
      },
      onOptimisticApply: (next) => {
        renderSettingsIfChanged(next);
      },
      onConfirmed: (confirmed) => {
        renderSettingsIfChanged(confirmed);
      },
      onRollback: (rollback, errorMessage) => {
        renderSettingsIfChanged(rollback);
        showToast(errorMessage || 'Could not save settings.', 'error');
      },
    });
  }

  function buildOptimisticPatchSettings(
    patch: Partial<ExtensionSettings>,
    replace: boolean,
  ): ExtensionSettings {
    if (replace) {
      const defaults = createDefaultSettings();
      return {
        ...defaults,
        ...patch,
        disabledAdapters: patch.disabledAdapters ?? [],
        siteRules: patch.siteRules ?? {},
        fileExplorerIcons: patch.fileExplorerIcons
          ? cloneFileExplorerIconsConfig(patch.fileExplorerIcons)
          : defaults.fileExplorerIcons,
      };
    }
    return {
      ...state.settings,
      ...patch,
      disabledAdapters: patch.disabledAdapters ?? state.settings.disabledAdapters,
      siteRules: patch.siteRules ?? state.settings.siteRules,
      fileExplorerIcons: patch.fileExplorerIcons
        ? cloneFileExplorerIconsConfig(patch.fileExplorerIcons)
        : state.settings.fileExplorerIcons,
    };
  }

  async function commitPatch(
    patch: Partial<ExtensionSettings>,
    replace = false,
  ): Promise<boolean> {
    const effectivePatch = coordinator.takeMergedPatch(patch, !replace);
    const optimistic = buildOptimisticPatchSettings(effectivePatch, replace);
    return commitOptimisticWrite(optimistic, () =>
      requestUpdateSettings(effectivePatch, replace),
    );
  }

  function flushPendingPatch(): void {
    coordinator.flushDebouncedPatch((patch) => {
      void commitPatch(patch);
    });
  }

  function commitPatchDebounced(
    patch: Partial<ExtensionSettings>,
    delayMs = 150,
  ): void {
    if (!inExtension) {
      void commitPatch(patch);
      return;
    }
    coordinator.queueDebouncedPatch(
      patch,
      delayMs,
      (nextPatch) => {
        renderSettingsIfChanged(buildOptimisticPatchSettings(nextPatch, false));
      },
      (flushedPatch) => {
        void commitPatch(flushedPatch);
      },
    );
  }

  async function commitUpsertSiteRule(
    hostname: string,
    rule: SiteRule,
    previousHostname?: string,
  ): Promise<boolean> {
    flushPendingPatch();
    const nextRules: Record<string, SiteRule> = { ...state.settings.siteRules };
    if (previousHostname && previousHostname !== hostname) {
      delete nextRules[previousHostname];
    }
    nextRules[hostname] = rule;

    const optimistic: ExtensionSettings = {
      ...state.settings,
      siteRules: nextRules,
    };

    return commitOptimisticWrite(optimistic, () =>
      requestUpsertSiteRule({ hostname, rule, previousHostname }),
    );
  }

  async function commitRemoveSiteRule(hostname: string): Promise<boolean> {
    flushPendingPatch();
    const nextRules: Record<string, SiteRule> = { ...state.settings.siteRules };
    delete nextRules[hostname];

    const optimistic: ExtensionSettings = {
      ...state.settings,
      siteRules: nextRules,
    };

    return commitOptimisticWrite(optimistic, () =>
      requestRemoveSiteRule(hostname),
    );
  }

  async function commitImportSettings(
    rawJson: string,
  ): Promise<ImportSettingsOutcome> {
    coordinator.clearDebouncedPatch();

    if (!inExtension) {
      const parsed = importSettingsJson(rawJson);
      if (!parsed.ok) {
        return { ok: false, error: parsed.error };
      }
      coordinator.initialize(parsed.settings);
      renderSettingsIfChanged(parsed.settings);
      return { ok: true, settings: parsed.settings };
    }

    try {
      const res = await coordinator.runTrackedExclusive(
        () => requestImportSettings(rawJson),
        (confirmed) => {
          if (confirmed.ok) {
            renderSettingsIfChanged(confirmed.settings);
          }
        },
      );
      return res.ok
        ? { ok: true, settings: res.settings }
        : { ok: false, error: res.error };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Could not import settings.',
      };
    }
  }

  return {
    state,
    inExtension,
    setRenderHandler(handler) {
      renderHandler = handler;
    },
    syncSettingsAndRender,
    applyExternalSettings,
    commitPatch,
    commitPatchDebounced,
    flushPendingPatch,
    commitUpsertSiteRule,
    commitRemoveSiteRule,
    commitImportSettings,
    showToast,
  };
}
