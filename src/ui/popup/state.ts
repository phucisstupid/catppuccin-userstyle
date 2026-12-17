/**
 * Popup State Store — Monotonic Optimistic-Save, Rollback & Diagnostics Sequencing
 *
 * Composes `createOptimisticSettingsCoordinator` with Popup-specific debounced
 * engine-mode commits and monotonic `diagSeq` diagnostics tracking.
 */

import { createDefaultSettings, createDefaultSiteRule } from '../../shared/defaults';
import {
  requestReapplyTheme,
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
  createOptimisticSettingsCoordinator,
  type SettingsWriteResponse,
} from '../shared/optimistic-store';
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
  let diagSeq = 0;
  let pendingDebouncedMode: Exclude<EngineMode, 'off'> | null = null;
  let modeDebounceTimer: number | undefined;

  function render(): void {
    renderHandler?.();
  }

  function applySettingsSnapshot(
    nextSettings: ExtensionSettings,
    refreshIfActiveTab: boolean,
  ): void {
    const nextJson = JSON.stringify(nextSettings);
    if (nextJson === lastRenderedSettingsJson) {
      return;
    }
    lastRenderedSettingsJson = nextJson;
    state.settings = nextSettings;
    render();
    if (refreshIfActiveTab && state.hostname && state.activeTabId !== undefined) {
      void refreshDiagnostics();
    }
  }

  const coordinator = createOptimisticSettingsCoordinator({
    inExtension,
    isMounted,
    getCurrentSettings: () => state.settings,
    fallbackLoadSettings: () => loadContentSettings(),
    hasExtraBusy: () => pendingDebouncedMode !== null,
    shouldSkipExternal: (nextSettings) =>
      JSON.stringify(nextSettings) === lastRenderedSettingsJson,
    onExternalApplied: (nextSettings) => {
      applySettingsSnapshot(nextSettings, true);
    },
    onReconciled: (nextSettings) => {
      applySettingsSnapshot(nextSettings, true);
    },
    onDrainConfirmed: (confirmed) => {
      const confirmedJson = JSON.stringify(confirmed);
      if (confirmedJson !== lastRenderedSettingsJson) {
        state.settings = confirmed;
        lastRenderedSettingsJson = confirmedJson;
        state.diagnosticsPending = false;
        render();
        void refreshDiagnostics();
      }
    },
  });

  function initializeSettings(settings: ExtensionSettings): void {
    state.settings = cloneSettings(settings);
    coordinator.initialize(state.settings);
    lastRenderedSettingsJson = JSON.stringify(state.settings);
  }

  function applyExternalSettings(nextSettings: ExtensionSettings): void {
    coordinator.applyExternalSettings(nextSettings);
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
    execute: () => Promise<SettingsWriteResponse>,
  ): Promise<void> {
    await coordinator.runWrite({
      optimistic,
      applyOptimisticBeforeAwait,
      execute,
      onOfflineApply: (next) => {
        state.settings = next;
        lastRenderedSettingsJson = JSON.stringify(next);
        ++diagSeq;
        state.diagnostics = computeMockDiagnostics(state);
        render();
      },
      onBeforeWrite: () => {
        ++diagSeq;
      },
      onOptimisticApply: (next) => {
        state.settings = next;
        lastRenderedSettingsJson = JSON.stringify(next);
        render();
      },
      onConfirmed: async (confirmed) => {
        state.settings = confirmed;
        lastRenderedSettingsJson = JSON.stringify(confirmed);
        await refreshDiagnostics();
      },
      onRollback: (rollback) => {
        state.settings = rollback;
        state.diagnosticsPending = false;
        lastRenderedSettingsJson = JSON.stringify(rollback);
        render();
      },
    });
  }

  function clearModeDebounceTimer(): void {
    if (modeDebounceTimer !== undefined) {
      window.clearTimeout(modeDebounceTimer);
      modeDebounceTimer = undefined;
    }
  }

  function applyOptimisticPatch(patch: Partial<ExtensionSettings>): ExtensionSettings {
    return {
      ...state.settings,
      ...patch,
      siteRules: patch.siteRules ?? state.settings.siteRules,
      disabledAdapters: patch.disabledAdapters ?? state.settings.disabledAdapters,
    };
  }

  async function commitPatch(patch: Partial<ExtensionSettings>): Promise<void> {
    const mergedPatch = coordinator.takeMergedPatch(patch, true);
    const optimistic = applyOptimisticPatch(mergedPatch);
    await commitWrite(optimistic, true, () => requestUpdateSettings(mergedPatch));
  }

  function flushDebouncedPatchOnly(): void {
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
        state.settings = applyOptimisticPatch(nextPatch);
        lastRenderedSettingsJson = JSON.stringify(state.settings);
        render();
      },
      (flushedPatch) => {
        void commitPatch(flushedPatch);
      },
    );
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
      coordinator.reconcileAfterDrain();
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
