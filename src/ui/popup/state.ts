/**
 * Popup State Store — Monotonic Optimistic-Save, Rollback & Diagnostics Sequencing
 *
 * Coordinates `saveSeq`, `lastConfirmedSeq`, and `diagSeq` so:
 * - Out-of-order responses never overwrite newer UI edits or regress rollback state
 * - Once all in-flight writes drain (`inFlightSaves === 0`), UI always converges
 *   to `lastConfirmedSettings` (preventing desync when an older save succeeds
 *   after a newer save failed and rolled back)
 * - Slow diagnostics or reapply responses never clobber fresher diagnostics
 */

import { createDefaultSettings, createDefaultSiteRule } from '../../shared/defaults';
import {
  requestReapplyTheme,
  requestSettings,
  requestTabDiagnostics,
  requestToggleSite,
  requestUpdateSettings,
  requestUpsertSiteRule,
} from '../../shared/messaging';
import {
  cloneSettings,
  findMatchingSiteRule,
  loadContentSettings,
} from '../../shared/storage-light';
import type {
  EngineMode,
  ExtensionSettings,
  PageDiagnostics,
  SiteRule,
} from '../../shared/types';
import {
  detectSystemPrefersDark,
  type PreviewQueryOverrides,
} from '../shared/ui-theme';
import { computeMockDiagnostics } from './preview-mock';

export interface PopupState {
  settings: ExtensionSettings;
  prefersDark: boolean;
  activeTabId: number | undefined;
  hostname: string;
  hostPermissionsGranted: boolean;
  diagnostics: PageDiagnostics | null;
  diagnosticsPending: boolean;
  standaloneQuery: PreviewQueryOverrides;
}

export type ReapplyOutcome = 'applied' | 'non-themeable' | 'failed';

export interface PopupStore {
  readonly state: PopupState;
  readonly inExtension: boolean;
  setRenderHandler(handler: () => void): void;
  initializeSettings(settings: ExtensionSettings): void;
  applyExternalSettings(nextSettings: ExtensionSettings): void;
  refreshDiagnostics(): Promise<void>;
  commitPatch(patch: Partial<ExtensionSettings>): Promise<void>;
  commitPatchDebounced(patch: Partial<ExtensionSettings>, delayMs?: number): void;
  flushPendingPatch(): void;
  commitModeSelection(mode: Exclude<EngineMode, 'off'>): Promise<void>;
  commitModeSelectionDebounced(
    mode: Exclude<EngineMode, 'off'>,
    delayMs?: number,
  ): void;
  commitSiteToggle(nextEnabled: boolean): Promise<void>;
  reapplyActiveTab(renderOnUpdate?: boolean): Promise<ReapplyOutcome>;
  handleSystemColorSchemeChange(nextPrefersDark: boolean): void;
}

export function createPopupStore(
  inExtension: boolean,
  isMounted: () => boolean = () => true,
): PopupStore {
  const state: PopupState = {
    settings: createDefaultSettings(),
    prefersDark: detectSystemPrefersDark(),
    activeTabId: undefined,
    hostname: '',
    hostPermissionsGranted: true,
    diagnostics: null,
    diagnosticsPending: inExtension,
    standaloneQuery: {},
  };

  let renderHandler: (() => void) | null = null;
  let lastRenderedSettingsJson = '';
  let lastConfirmedSettings: ExtensionSettings | null = null;
  let saveSeq = 0;
  let lastConfirmedSeq = 0;
  let diagSeq = 0;
  let inFlightSaves = 0;
  let pendingDebouncedPatch: Partial<ExtensionSettings> | null = null;
  let debounceTimer: number | undefined;
  let pendingDebouncedMode: Exclude<EngineMode, 'off'> | null = null;
  let modeDebounceTimer: number | undefined;
  let sawExternalChangeWhileBusy = false;
  let reconcilingExternal = false;

  const MAX_RECONCILE_PASSES = 5;

  function render(): void {
    renderHandler?.();
  }

  function isBusy(): boolean {
    return (
      inFlightSaves > 0 ||
      pendingDebouncedPatch !== null ||
      pendingDebouncedMode !== null
    );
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
      return await loadContentSettings();
    } catch {
      return null;
    }
  }

  function applyReconciledSettings(nextSettings: ExtensionSettings): void {
    const nextJson = JSON.stringify(nextSettings);
    const nextSeq = ++saveSeq;
    recordConfirmedSettings(nextSettings, nextSeq);
    if (nextJson === lastRenderedSettingsJson) {
      return;
    }
    lastRenderedSettingsJson = nextJson;
    state.settings = cloneSettings(nextSettings);
    render();
    if (state.hostname && state.activeTabId !== undefined) {
      void refreshDiagnostics();
    }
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
      const confirmedJson = JSON.stringify(lastConfirmedSettings);
      if (confirmedJson !== lastRenderedSettingsJson) {
        state.settings = cloneSettings(lastConfirmedSettings);
        lastRenderedSettingsJson = confirmedJson;
        state.diagnosticsPending = false;
        render();
        void refreshDiagnostics();
      }
    }
    if (sawExternalChangeWhileBusy) {
      void reconcileExternalSettings();
    }
  }

  function initializeSettings(settings: ExtensionSettings): void {
    state.settings = cloneSettings(settings);
    const initSeq = ++saveSeq;
    recordConfirmedSettings(state.settings, initSeq);
    lastRenderedSettingsJson = JSON.stringify(state.settings);
  }

  function applyExternalSettings(nextSettings: ExtensionSettings): void {
    if (isBusy() || reconcilingExternal) {
      sawExternalChangeWhileBusy = true;
      return;
    }
    const nextJson = JSON.stringify(nextSettings);
    if (nextJson === lastRenderedSettingsJson) return;
    lastRenderedSettingsJson = nextJson;
    const nextSeq = ++saveSeq;
    recordConfirmedSettings(nextSettings, nextSeq);
    state.settings = cloneSettings(nextSettings);
    render();
    if (state.hostname && state.activeTabId !== undefined) {
      void refreshDiagnostics();
    }
  }

  async function refreshDiagnostics(): Promise<void> {
    const myDiagSeq = ++diagSeq;
    if (!inExtension) {
      state.diagnosticsPending = false;
      state.diagnostics = computeMockDiagnostics(state);
      render();
      return;
    }
    if (!state.hostname || state.activeTabId === undefined) {
      state.diagnosticsPending = false;
      state.diagnostics = null;
      render();
      return;
    }
    try {
      const res = await requestTabDiagnostics(state.activeTabId);
      if (myDiagSeq !== diagSeq) {
        return;
      }
      if (res.ok) {
        state.diagnostics = res.diagnostics;
      }
    } finally {
      if (myDiagSeq === diagSeq) {
        state.diagnosticsPending = false;
        render();
      }
    }
  }

  async function commitWrite(
    optimistic: ExtensionSettings,
    applyOptimisticBeforeAwait: boolean,
    execute: () => Promise<
      { ok: true; settings?: ExtensionSettings } | { ok: false; error: string }
    >,
  ): Promise<void> {
    const prevSettings = cloneSettings(lastConfirmedSettings ?? state.settings);

    if (!inExtension) {
      state.settings = optimistic;
      lastRenderedSettingsJson = JSON.stringify(optimistic);
      const mySeq = ++saveSeq;
      ++diagSeq;
      recordConfirmedSettings(optimistic, mySeq);
      state.diagnostics = computeMockDiagnostics(state);
      render();
      return;
    }

    const mySeq = ++saveSeq;
    ++diagSeq;
    if (applyOptimisticBeforeAwait) {
      state.settings = optimistic;
      lastRenderedSettingsJson = JSON.stringify(optimistic);
      render();
    }

    inFlightSaves++;
    try {
      const res = await execute();
      if (mySeq !== saveSeq) {
        if (res.ok && res.settings) {
          recordConfirmedSettings(res.settings, mySeq);
        }
        return;
      }
      if (res.ok) {
        const confirmed = res.settings ?? optimistic;
        state.settings = confirmed;
        recordConfirmedSettings(confirmed, mySeq);
        lastRenderedSettingsJson = JSON.stringify(confirmed);
        await refreshDiagnostics();
      } else {
        const rollback = cloneSettings(lastConfirmedSettings ?? prevSettings);
        state.settings = rollback;
        state.diagnosticsPending = false;
        lastRenderedSettingsJson = JSON.stringify(rollback);
        render();
      }
    } catch {
      if (mySeq === saveSeq) {
        const rollback = cloneSettings(lastConfirmedSettings ?? prevSettings);
        state.settings = rollback;
        state.diagnosticsPending = false;
        lastRenderedSettingsJson = JSON.stringify(rollback);
        render();
      }
    } finally {
      inFlightSaves = Math.max(0, inFlightSaves - 1);
      reconcileAfterDrain();
    }
  }

  function clearDebounceTimer(): void {
    if (debounceTimer !== undefined) {
      window.clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
  }

  function clearModeDebounceTimer(): void {
    if (modeDebounceTimer !== undefined) {
      window.clearTimeout(modeDebounceTimer);
      modeDebounceTimer = undefined;
    }
  }

  async function commitPatch(patch: Partial<ExtensionSettings>): Promise<void> {
    clearDebounceTimer();
    const mergedPatch =
      pendingDebouncedPatch !== null
        ? { ...pendingDebouncedPatch, ...patch }
        : patch;
    pendingDebouncedPatch = null;

    const optimistic: ExtensionSettings = {
      ...state.settings,
      ...mergedPatch,
      siteRules: mergedPatch.siteRules ?? state.settings.siteRules,
      disabledAdapters:
        mergedPatch.disabledAdapters ?? state.settings.disabledAdapters,
    };
    await commitWrite(optimistic, true, () => requestUpdateSettings(mergedPatch));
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
    state.settings = {
      ...state.settings,
      ...patch,
      siteRules: patch.siteRules ?? state.settings.siteRules,
      disabledAdapters: patch.disabledAdapters ?? state.settings.disabledAdapters,
    };
    lastRenderedSettingsJson = JSON.stringify(state.settings);
    render();

    clearDebounceTimer();
    debounceTimer = window.setTimeout(() => {
      debounceTimer = undefined;
      flushDebouncedPatchOnly();
    }, delayMs);
  }

  function flushDebouncedPatchOnly(): void {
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

  function flushDebouncedModeOnly(): void {
    clearModeDebounceTimer();
    if (pendingDebouncedMode === null) {
      return;
    }
    const mode = pendingDebouncedMode;
    pendingDebouncedMode = null;
    if (!isMounted()) {
      return;
    }
    if (!state.hostname) {
      reconcileAfterDrain();
      return;
    }
    void commitModeSelection(mode);
  }

  function flushPendingPatch(): void {
    flushDebouncedPatchOnly();
    flushDebouncedModeOnly();
  }

  function buildSiteRuleForCurrentHost(
    overrides: Partial<SiteRule>,
  ): SiteRule {
    const existingExact = state.settings.siteRules[state.hostname];
    const matched = findMatchingSiteRule(state.settings.siteRules, state.hostname);
    const base =
      existingExact ??
      (matched
        ? createDefaultSiteRule(state.hostname, {
            enabled: matched.rule.enabled,
            mode: matched.rule.mode,
            flavor: matched.rule.flavor,
            accent: matched.rule.accent,
            customCss: matched.rule.customCss,
          })
        : createDefaultSiteRule(state.hostname));
    return {
      ...base,
      ...overrides,
      hostname: state.hostname,
    };
  }

  async function commitModeSelection(
    mode: Exclude<EngineMode, 'off'>,
  ): Promise<void> {
    if (!state.hostname) return;
    clearModeDebounceTimer();
    pendingDebouncedMode = null;
    flushDebouncedPatchOnly();
    const nextRule = buildSiteRuleForCurrentHost({ mode, enabled: true });
    const optimistic: ExtensionSettings = {
      ...state.settings,
      siteRules: {
        ...state.settings.siteRules,
        [state.hostname]: nextRule,
      },
    };
    await commitWrite(optimistic, true, () =>
      requestUpsertSiteRule({ hostname: state.hostname, rule: nextRule }),
    );
  }

  function commitModeSelectionDebounced(
    mode: Exclude<EngineMode, 'off'>,
    delayMs = 150,
  ): void {
    if (!state.hostname) return;
    if (!inExtension) {
      void commitModeSelection(mode);
      return;
    }
    pendingDebouncedMode = mode;
    const nextRule = buildSiteRuleForCurrentHost({ mode, enabled: true });
    state.settings = {
      ...state.settings,
      siteRules: {
        ...state.settings.siteRules,
        [state.hostname]: nextRule,
      },
    };
    lastRenderedSettingsJson = JSON.stringify(state.settings);
    render();

    clearModeDebounceTimer();
    modeDebounceTimer = window.setTimeout(() => {
      modeDebounceTimer = undefined;
      flushDebouncedModeOnly();
    }, delayMs);
  }

  async function commitSiteToggle(nextEnabled: boolean): Promise<void> {
    if (!state.hostname) return;
    clearModeDebounceTimer();
    pendingDebouncedMode = null;
    flushDebouncedPatchOnly();
    const baseRule = buildSiteRuleForCurrentHost({});
    const nextRule: SiteRule = {
      ...baseRule,
      enabled: nextEnabled,
      mode: nextEnabled && baseRule.mode === 'off' ? 'auto' : baseRule.mode,
    };
    const optimistic: ExtensionSettings = {
      ...state.settings,
      siteRules: {
        ...state.settings.siteRules,
        [state.hostname]: nextRule,
      },
    };
    await commitWrite(optimistic, !inExtension, () =>
      requestToggleSite({
        hostname: state.hostname,
        tabId: state.activeTabId,
        enabled: nextEnabled,
      }),
    );
  }

  async function reapplyActiveTab(
    renderOnUpdate = true,
  ): Promise<ReapplyOutcome> {
    if (!inExtension) {
      ++diagSeq;
      state.diagnostics = computeMockDiagnostics(state);
      if (renderOnUpdate) {
        render();
      }
      return 'applied';
    }

    const myDiagSeq = ++diagSeq;
    const res = await requestReapplyTheme({ tabId: state.activeTabId });
    if (res.ok && res.diagnostics != null) {
      if (myDiagSeq === diagSeq) {
        state.diagnostics = res.diagnostics;
        state.diagnosticsPending = false;
        if (renderOnUpdate) {
          render();
        }
      }
      return res.diagnostics.nonThemeableDocument ? 'non-themeable' : 'applied';
    }
    if (myDiagSeq === diagSeq) {
      state.diagnostics = null;
      state.diagnosticsPending = false;
      if (renderOnUpdate) {
        render();
      }
    }
    return 'failed';
  }

  function handleSystemColorSchemeChange(nextPrefersDark: boolean): void {
    state.prefersDark = nextPrefersDark;
    if (!inExtension) {
      ++diagSeq;
      state.diagnostics = computeMockDiagnostics(state);
    }
    render();
  }

  return {
    state,
    inExtension,
    setRenderHandler(handler) {
      renderHandler = handler;
    },
    initializeSettings,
    applyExternalSettings,
    refreshDiagnostics,
    commitPatch,
    commitPatchDebounced,
    flushPendingPatch,
    commitModeSelection,
    commitModeSelectionDebounced,
    commitSiteToggle,
    reapplyActiveTab,
    handleSystemColorSchemeChange,
  };
}
