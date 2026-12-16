/**
 * Shared Options state store, monotonic optimistic-save sequencing,
 * diff-scoped slice rendering, and lightweight DOM helpers.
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
  requestSettings,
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
import { detectSystemPrefersDark, resolveUiFlavor } from '../shared/ui-theme';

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

const SVG_NS = 'http://www.w3.org/2000/svg';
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
    a.adaptiveFallback === b.adaptiveFallback &&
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

  // Monotonic optimistic-save sequence counters:
  // - `saveSeq` orders outgoing writes & authoritative snapshots so stale
  //   responses or storage echoes never overwrite newer UI state.
  // - `lastConfirmedSeq` ensures an older slow response settling after a newer
  //   confirmed write/import can never regress `lastConfirmedSettings`.
  let saveSeq = 0;
  let lastConfirmedSeq = 0;
  let inFlightSaves = 0;
  let lastConfirmedSettings: ExtensionSettings | null = null;
  let pendingDebouncedPatch: Partial<ExtensionSettings> | null = null;
  let debounceTimer: number | undefined;
  let sawExternalChangeWhileBusy = false;
  let reconcilingExternal = false;

  const MAX_RECONCILE_PASSES = 5;

  function isBusy(): boolean {
    return inFlightSaves > 0 || pendingDebouncedPatch !== null;
  }

  function clearDebounceTimer(): void {
    if (debounceTimer !== undefined) {
      window.clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
  }

  function recordConfirmedSettings(
    settings: ExtensionSettings,
    seq: number,
  ): void {
    if (seq > lastConfirmedSeq) {
      lastConfirmedSeq = seq;
      lastConfirmedSettings = cloneSettings(settings);
    }
  }

  async function fetchAuthoritativeSettings(): Promise<ExtensionSettings | null> {
    try {
      const res = await requestSettings();
      if (res.ok) {
        return res.settings;
      }
    } catch {
      // Fall back to direct storage.local read below.
    }
    try {
      return await loadSettings();
    } catch {
      return null;
    }
  }

  function applyReconciledSettings(nextSettings: ExtensionSettings): void {
    const nextSeq = ++saveSeq;
    recordConfirmedSettings(nextSettings, nextSeq);
    renderSettingsIfChanged(cloneSettings(nextSettings));
  }

  async function reconcileExternalSettings(): Promise<void> {
    if (!inExtension || !isMounted() || reconcilingExternal) {
      return;
    }
    reconcilingExternal = true;
    try {
      let passes = 0;
      while (sawExternalChangeWhileBusy && passes < MAX_RECONCILE_PASSES) {
        if (!isMounted() || isBusy()) {
          return;
        }
        passes++;
        sawExternalChangeWhileBusy = false;
        const seqBeforeReconcile = saveSeq;

        const fetched = await fetchAuthoritativeSettings();
        if (!isMounted()) {
          return;
        }
        if (isBusy()) {
          // A new local save or debounced edit started while reconciling;
          // preserve the dirty flag so reconciliation runs once it drains.
          sawExternalChangeWhileBusy = true;
          return;
        }
        if (saveSeq !== seqBeforeReconcile) {
          if (lastConfirmedSeq <= seqBeforeReconcile) {
            // A local write started and failed while reconciling, rolling back
            // to pre-reconcile state; re-fetch to converge with storage.local.
            sawExternalChangeWhileBusy = true;
            continue;
          }
          continue;
        }
        if (fetched !== null) {
          applyReconciledSettings(fetched);
        }
      }
      if (passes >= MAX_RECONCILE_PASSES) {
        sawExternalChangeWhileBusy = false;
      }
    } finally {
      reconcilingExternal = false;
    }
  }

  function reconcileAfterDrain(): void {
    if (isBusy()) {
      return;
    }
    if (lastConfirmedSettings !== null) {
      // Reconcile UI to the latest confirmed state once all in-flight writes
      // drain, preventing desync if an older save succeeded after a newer
      // save failed and rolled back to a pre-older snapshot.
      renderSettingsIfChanged(cloneSettings(lastConfirmedSettings));
    }
    if (sawExternalChangeWhileBusy) {
      void reconcileExternalSettings();
    }
  }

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

  function syncSettingsAndRender(
    nextSettings: ExtensionSettings,
    markConfirmed = false,
  ): void {
    if (markConfirmed) {
      clearDebounceTimer();
      pendingDebouncedPatch = null;
      const nextSeq = ++saveSeq;
      recordConfirmedSettings(nextSettings, nextSeq);
    }
    renderSettingsIfChanged(nextSettings);
    if (markConfirmed && sawExternalChangeWhileBusy && !isBusy()) {
      void reconcileExternalSettings();
    }
  }

  function applyExternalSettings(nextSettings: ExtensionSettings): void {
    if (isBusy() || reconcilingExternal) {
      sawExternalChangeWhileBusy = true;
      return;
    }
    syncSettingsAndRender(cloneSettings(nextSettings), true);
  }

  async function commitOptimisticWrite(
    optimistic: ExtensionSettings,
    execute: () => Promise<
      { ok: true; settings?: ExtensionSettings } | { ok: false; error: string }
    >,
  ): Promise<boolean> {
    const prevSettings = cloneSettings(lastConfirmedSettings ?? state.settings);
    const mySeq = ++saveSeq;
    if (!inExtension) {
      recordConfirmedSettings(optimistic, mySeq);
      renderSettingsIfChanged(optimistic);
      return true;
    }

    renderSettingsIfChanged(optimistic);

    inFlightSaves++;
    try {
      const res = await execute();
      if (mySeq !== saveSeq) {
        // A newer user edit or authoritative sync superseded this request —
        // advance `lastConfirmedSettings` monotonically only if no newer write
        // or import has already been confirmed.
        if (res.ok && res.settings) {
          recordConfirmedSettings(res.settings, mySeq);
        }
        return res.ok;
      }
      if (res.ok) {
        const confirmed = res.settings ?? optimistic;
        recordConfirmedSettings(confirmed, mySeq);
        renderSettingsIfChanged(confirmed);
        return true;
      }
      const rollback = cloneSettings(lastConfirmedSettings ?? prevSettings);
      renderSettingsIfChanged(rollback);
      showToast(res.error || 'Could not save settings.', 'error');
      return false;
    } catch (err) {
      if (mySeq === saveSeq) {
        const rollback = cloneSettings(lastConfirmedSettings ?? prevSettings);
        renderSettingsIfChanged(rollback);
        showToast(
          err instanceof Error ? err.message : 'Could not save settings.',
          'error',
        );
      }
      return false;
    } finally {
      inFlightSaves = Math.max(0, inFlightSaves - 1);
      reconcileAfterDrain();
    }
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
    clearDebounceTimer();
    const effectivePatch =
      !replace && pendingDebouncedPatch !== null
        ? { ...pendingDebouncedPatch, ...patch }
        : patch;
    pendingDebouncedPatch = null;

    const optimistic = buildOptimisticPatchSettings(effectivePatch, replace);
    return commitOptimisticWrite(optimistic, () =>
      requestUpdateSettings(effectivePatch, replace),
    );
  }

  function commitPatchDebounced(
    patch: Partial<ExtensionSettings>,
    delayMs = 150,
  ): void {
    if (!inExtension) {
      void commitPatch(patch);
      return;
    }
    pendingDebouncedPatch =
      pendingDebouncedPatch !== null
        ? { ...pendingDebouncedPatch, ...patch }
        : { ...patch };
    renderSettingsIfChanged(buildOptimisticPatchSettings(patch, false));

    clearDebounceTimer();
    debounceTimer = window.setTimeout(() => {
      debounceTimer = undefined;
      flushPendingPatch();
    }, delayMs);
  }

  function flushPendingPatch(): void {
    clearDebounceTimer();
    if (pendingDebouncedPatch === null) {
      return;
    }
    const patch = pendingDebouncedPatch;
    pendingDebouncedPatch = null;
    if (!isMounted()) {
      return;
    }
    void commitPatch(patch);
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
    clearDebounceTimer();
    pendingDebouncedPatch = null;

    if (!inExtension) {
      const parsed = importSettingsJson(rawJson);
      if (!parsed.ok) {
        return { ok: false, error: parsed.error };
      }
      const mySeq = ++saveSeq;
      recordConfirmedSettings(parsed.settings, mySeq);
      renderSettingsIfChanged(parsed.settings);
      return { ok: true, settings: parsed.settings };
    }

    const mySeq = ++saveSeq;
    inFlightSaves++;
    try {
      const res = await requestImportSettings(rawJson);
      if (!res.ok) {
        return { ok: false, error: res.error };
      }
      if (mySeq !== saveSeq) {
        recordConfirmedSettings(res.settings, mySeq);
        return { ok: true, settings: res.settings };
      }
      recordConfirmedSettings(res.settings, mySeq);
      renderSettingsIfChanged(res.settings);
      return { ok: true, settings: res.settings };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Could not import settings.',
      };
    } finally {
      inFlightSaves = Math.max(0, inFlightSaves - 1);
      reconcileAfterDrain();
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
