/**
 * Options View 4: Advanced
 *
 * Universal adaptive-engine options, JSON export/import (file upload + collapsible
 * paste panel), inline two-click Reset confirmation, and versioned colophon.
 */

import { getCommandShortcut, runtimeApi } from '../../shared/browser-api';
import {
  createDefaultSettings,
  MAX_IMPORT_JSON_BYTES,
} from '../../shared/defaults';
import {
  requestExportSettings,
  requestImportSettings,
} from '../../shared/messaging';
import { exportSettingsJson, importSettingsJson } from '../../shared/storage';
import type { ExtensionSettings } from '../../shared/types';
import { byId, copyToClipboard, type OptionsStore } from './state';

export interface AdvancedViewHandle {
  render(): void;
  disarmReset(restoreFocus?: boolean): void;
  isResetArmed(): boolean;
}

export interface AdvancedViewHooks {
  readonly onBeforeReset: () => void;
}

export function createAdvancedView(
  store: OptionsStore,
  hooks: AdvancedViewHooks,
): AdvancedViewHandle {
  const { state, inExtension } = store;

  const optAdaptiveFallback = byId<HTMLInputElement>('opt-adaptive-fallback');
  const optContrastBoost = byId<HTMLInputElement>('opt-contrast-boost');
  const optPreserveMedia = byId<HTMLInputElement>('opt-preserve-media');
  const exportCopyBtn = byId<HTMLButtonElement>('export-copy-btn');
  const exportDownloadBtn = byId<HTMLButtonElement>('export-download-btn');
  const importFileBtn = byId<HTMLButtonElement>('import-file-btn');
  const importFileInput = byId<HTMLInputElement>('import-file-input');
  const importTogglePasteBtn = byId<HTMLButtonElement>('import-toggle-paste-btn');
  const importPastePanel = byId<HTMLDivElement>('import-paste-panel');
  const importJsonInput = byId<HTMLTextAreaElement>('import-json-input');
  const importApplyBtn = byId<HTMLButtonElement>('import-apply-btn');
  const importFeedback = byId<HTMLSpanElement>('import-feedback');
  const resetDefaultsBtn = byId<HTMLButtonElement>('reset-defaults-btn');
  const resetCancelBtn = byId<HTMLButtonElement>('reset-cancel-btn');
  const colophonVersion = byId<HTMLSpanElement>('colophon-version');
  const colophonShortcutSep = document.getElementById('colophon-shortcut-sep');
  const colophonShortcutWrap = document.getElementById('colophon-shortcut-wrap');
  const colophonShortcut = document.getElementById('colophon-shortcut');

  let resetTimer: number | undefined;

  if (inExtension) {
    const manifest = runtimeApi.getManifest();
    if (typeof manifest.version === 'string' && manifest.version) {
      colophonVersion.textContent = `v${manifest.version}`;
    }
    void getCommandShortcut('toggle-site').then((shortcut) => {
      if (shortcut === null || !colophonShortcut) return;
      if (shortcut.length > 0) {
        colophonShortcut.textContent = shortcut;
        if (colophonShortcutWrap) colophonShortcutWrap.hidden = false;
        if (colophonShortcutSep) colophonShortcutSep.hidden = false;
      } else {
        if (colophonShortcutWrap) colophonShortcutWrap.hidden = true;
        if (colophonShortcutSep) colophonShortcutSep.hidden = true;
      }
    });
  }

  function clearImportFeedback(): void {
    importFeedback.hidden = true;
    importFeedback.textContent = '';
    importFeedback.classList.remove('is-success', 'is-error');
  }

  function render(): void {
    optAdaptiveFallback.checked = state.settings.adaptiveFallback;
    optContrastBoost.checked = state.settings.adaptiveContrastBoost;
    optPreserveMedia.checked = state.settings.preserveMedia;
  }

  async function getLatestExportJson(): Promise<string> {
    if (inExtension) {
      const res = await requestExportSettings();
      if (res.ok) return res.json;
    }
    return exportSettingsJson(state.settings);
  }

  async function applyImportedJson(
    rawJson: string,
    source: 'paste' | 'file',
  ): Promise<void> {
    clearImportFeedback();

    if (source === 'paste' && !rawJson.trim()) {
      importFeedback.textContent = 'Paste exported JSON first.';
      importFeedback.classList.add('is-error');
      importFeedback.hidden = false;
      importJsonInput.focus();
      return;
    }

    let nextSettings: ExtensionSettings;
    if (inExtension) {
      const res = await requestImportSettings(rawJson);
      if (!res.ok) {
        if (source === 'paste' || !importPastePanel.hidden) {
          importFeedback.textContent = res.error;
          importFeedback.classList.add('is-error');
          importFeedback.hidden = false;
        }
        store.showToast(res.error, 'error');
        return;
      }
      nextSettings = res.settings;
    } else {
      const parsed = importSettingsJson(rawJson);
      if (!parsed.ok) {
        if (source === 'paste' || !importPastePanel.hidden) {
          importFeedback.textContent = parsed.error;
          importFeedback.classList.add('is-error');
          importFeedback.hidden = false;
        }
        store.showToast(parsed.error, 'error');
        return;
      }
      nextSettings = parsed.settings;
    }

    store.syncSettingsAndRender(nextSettings, true);
    if (source === 'paste' || !importPastePanel.hidden) {
      importFeedback.textContent = 'Settings imported.';
      importFeedback.classList.add('is-success');
      importFeedback.hidden = false;
    }
    store.showToast('Settings imported.', 'success');
  }

  function disarmReset(restoreFocus = false): void {
    const shouldFocusReset =
      restoreFocus || document.activeElement === resetCancelBtn;
    state.resetArmed = false;
    resetDefaultsBtn.textContent = 'Reset';
    resetDefaultsBtn.classList.remove('btn-danger-solid');
    resetDefaultsBtn.classList.add('btn-danger-quiet');
    resetCancelBtn.hidden = true;
    if (resetTimer !== undefined) {
      window.clearTimeout(resetTimer);
      resetTimer = undefined;
    }
    if (shouldFocusReset) {
      resetDefaultsBtn.focus();
    }
  }

  // Event wiring
  optAdaptiveFallback.addEventListener('change', () => {
    void store.commitPatch({ adaptiveFallback: optAdaptiveFallback.checked });
  });

  optContrastBoost.addEventListener('change', () => {
    void store.commitPatch({
      adaptiveContrastBoost: optContrastBoost.checked,
    });
  });

  optPreserveMedia.addEventListener('change', () => {
    void store.commitPatch({ preserveMedia: optPreserveMedia.checked });
  });

  exportCopyBtn.addEventListener('click', () => {
    void (async () => {
      const json = await getLatestExportJson();
      const copied = await copyToClipboard(json);
      store.showToast(
        copied ? 'Settings JSON copied.' : 'Unable to copy to clipboard.',
        copied ? 'success' : 'error',
      );
    })();
  });

  exportDownloadBtn.addEventListener('click', () => {
    void (async () => {
      const json = await getLatestExportJson();
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'catppuccin-settings.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      store.showToast('Downloaded catppuccin-settings.json', 'success');
    })();
  });

  importFileBtn.addEventListener('click', () => {
    importFileInput.click();
  });

  importTogglePasteBtn.addEventListener('click', () => {
    const nextHidden = !importPastePanel.hidden;
    importPastePanel.hidden = nextHidden;
    importTogglePasteBtn.setAttribute('aria-expanded', String(!nextHidden));
    if (nextHidden) {
      clearImportFeedback();
    } else {
      importJsonInput.focus();
    }
  });

  importJsonInput.addEventListener('input', () => {
    if (!importFeedback.hidden) {
      clearImportFeedback();
    }
  });

  importFileInput.addEventListener('change', () => {
    const file = importFileInput.files?.[0];
    if (!file) return;
    if (file.size > MAX_IMPORT_JSON_BYTES) {
      const message = 'Import file exceeds the 512 KB size limit.';
      if (!importPastePanel.hidden) {
        importFeedback.textContent = message;
        importFeedback.classList.add('is-error');
        importFeedback.hidden = false;
      }
      store.showToast(message, 'error');
      importFileInput.value = '';
      return;
    }
    void (async () => {
      try {
        const text = await file.text();
        await applyImportedJson(text, 'file');
      } catch (err) {
        store.showToast(
          err instanceof Error ? err.message : 'Unable to read file.',
          'error',
        );
      } finally {
        importFileInput.value = '';
      }
    })();
  });

  importApplyBtn.addEventListener('click', () => {
    void applyImportedJson(importJsonInput.value, 'paste');
  });

  resetDefaultsBtn.addEventListener('click', () => {
    if (!state.resetArmed) {
      state.resetArmed = true;
      resetDefaultsBtn.textContent = 'Confirm reset';
      resetDefaultsBtn.classList.remove('btn-danger-quiet');
      resetDefaultsBtn.classList.add('btn-danger-solid');
      resetCancelBtn.hidden = false;
      resetTimer = window.setTimeout(() => disarmReset(false), 6000);
      return;
    }

    disarmReset();
    hooks.onBeforeReset();
    void (async () => {
      if (await store.commitPatch(createDefaultSettings(), true)) {
        store.showToast('Settings restored to defaults.', 'success');
      }
    })();
  });

  resetCancelBtn.addEventListener('click', () => disarmReset(true));

  return {
    render,
    disarmReset,
    isResetArmed: () => state.resetArmed,
  };
}
