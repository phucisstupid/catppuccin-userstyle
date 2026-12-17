/**
 * Catppuccin Web Theme — Settings Bootstrapper
 *
 * Composes 4 focused view modules (`view-theme`, `view-websites`, `view-icons`,
 * `view-advanced`) over a single diff-scoped, sequence-ordered OptionsStore:
 * - Zero redundant `GET_ADAPTERS` IPC (`ADAPTER_METADATA` is bundled statically)
 * - Lazy `GET_FILE_ICONS_PACK` loading only when the File Icons view is opened
 * - Vertical WAI-ARIA tablist navigation with URL hash sync
 * - Firefox MV3 optional host-permissions banner when site access is missing
 */

import {
  hasHostPermissions,
  isExtensionContext,
  onPermissionsAdded,
  onPermissionsRemoved,
  requestHostPermissions,
  storageLocal,
} from '../../shared/browser-api';
import { createDefaultSettings, STORAGE_KEY } from '../../shared/defaults';
import { requestReapplyTheme, requestSettings } from '../../shared/messaging';
import {
  loadSettings,
  migrateSettings,
  subscribeSettings,
} from '../../shared/storage';
import {
  applySettingsTheme,
  applyStandaloneQueryOverrides,
  watchSystemColorScheme,
} from '../shared/ui-theme';
import {
  byId,
  createOptionsStore,
  resolveView,
  type ViewId,
} from './state';
import { createAdvancedView } from './view-advanced';
import { createIconsView } from './view-icons';
import { createThemeView } from './view-theme';
import { createWebsitesView } from './view-websites';

async function initOptions(): Promise<void> {
  const inExtension = isExtensionContext();
  const optionsRoot =
    document.getElementById('options-root') ??
    document.querySelector<HTMLElement>('.settings-shell');
  const isMounted = (): boolean =>
    optionsRoot ? optionsRoot.isConnected : document.body.isConnected;
  const store = createOptionsStore(inExtension, isMounted);
  const { state } = store;

  // Navigation & host-permission banner
  const sidebarNav = byId<HTMLElement>('sidebar-nav');
  const navButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('.sidebar-nav .nav-item'),
  );
  const viewPanels = new Map<ViewId, HTMLElement>([
    ['theme', byId<HTMLElement>('view-theme')],
    ['websites', byId<HTMLElement>('view-websites')],
    ['icons', byId<HTMLElement>('view-icons')],
    ['advanced', byId<HTMLElement>('view-advanced')],
  ]);

  const permissionBanner = document.getElementById('host-permission-banner');
  const grantPermissionBtn = document.getElementById(
    'grant-host-permission-btn',
  ) as HTMLButtonElement | null;

  // Mount per-view controllers
  const themeView = createThemeView(store);
  const websitesView = createWebsitesView(store);
  const iconsView = createIconsView(store);
  const advancedView = createAdvancedView(store, {
    onBeforeReset: () => websitesView.closeRuleEditor(),
  });

  store.setRenderHandler((slices) => {
    if (slices.theme) themeView.render();
    if (slices.rules) websitesView.renderSiteRules();
    if (slices.websites) websitesView.renderWebsites();
    if (slices.icons) iconsView.render();
    if (slices.advanced) advancedView.render();
  });

  function setActiveView(view: ViewId, syncHash = false): void {
    if (view !== 'websites' && websitesView.isRuleEditorOpen()) {
      websitesView.closeRuleEditor();
    }
    state.activeView = view;
    for (const btn of navButtons) {
      const isSelected = btn.dataset.tab === view;
      btn.classList.toggle('is-active', isSelected);
      btn.setAttribute('aria-selected', String(isSelected));
      btn.tabIndex = isSelected ? 0 : -1;
    }
    for (const [id, panel] of viewPanels) {
      panel.hidden = id !== view;
    }
    if (view === 'icons') {
      iconsView.ensurePackLoaded();
    }
    if (syncHash) {
      try {
        if (window.location.protocol !== 'file:') {
          const nextUrl = `${window.location.pathname}${window.location.search}#${view}`;
          window.history.replaceState(null, '', nextUrl);
        }
      } catch {
        // Ignore restricted history APIs in embedded preview frames.
      }
    }
  }

  for (const btn of navButtons) {
    btn.addEventListener('click', () => {
      const target = resolveView(btn.dataset.tab);
      if (target) setActiveView(target, true);
    });
  }

  sidebarNav.addEventListener('keydown', (e) => {
    const idx = navButtons.indexOf(e.target as HTMLButtonElement);
    if (idx === -1) return;
    let nextIdx = -1;
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
      nextIdx = (idx + 1) % navButtons.length;
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
      nextIdx = (idx - 1 + navButtons.length) % navButtons.length;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = navButtons.length - 1;
    }
    if (nextIdx === -1) return;
    e.preventDefault();
    const targetBtn = navButtons[nextIdx]!;
    const targetView = resolveView(targetBtn.dataset.tab);
    if (targetView) {
      setActiveView(targetView, true);
      targetBtn.focus();
    }
  });

  // Global Escape handler for open Rule Editor or armed Reset confirmation
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (websitesView.isRuleEditorOpen()) {
      e.preventDefault();
      websitesView.closeRuleEditor(true);
    } else if (advancedView.isResetArmed()) {
      e.preventDefault();
      advancedView.disarmReset(true);
    }
  });

  // Firefox MV3 optional host-permissions banner (live-synced across Popup & about:addons)
  let permSyncSeq = 0;

  async function refreshHostPermissionBanner(): Promise<void> {
    if (!inExtension || !permissionBanner || !isMounted()) {
      return;
    }
    const seq = ++permSyncSeq;
    const granted = await hasHostPermissions();
    if (seq !== permSyncSeq || !isMounted()) {
      return;
    }
    permissionBanner.hidden = granted;
  }

  let unsubscribePermAdded: (() => void) | null = null;
  let unsubscribePermRemoved: (() => void) | null = null;

  function unsubscribePermissionListeners(): void {
    unsubscribePermAdded?.();
    unsubscribePermAdded = null;
    unsubscribePermRemoved?.();
    unsubscribePermRemoved = null;
  }

  if (inExtension && permissionBanner) {
    unsubscribePermAdded = onPermissionsAdded(() => {
      void refreshHostPermissionBanner();
    });
    unsubscribePermRemoved = onPermissionsRemoved(() => {
      void refreshHostPermissionBanner();
    });
  }

  if (permissionBanner && grantPermissionBtn) {
    grantPermissionBtn.addEventListener('click', () => {
      // Invoke requestHostPermissions() synchronously in the user gesture handler.
      const requestPromise = requestHostPermissions();
      grantPermissionBtn.disabled = true;
      void requestPromise
        .then(async (granted) => {
          ++permSyncSeq;
          permissionBanner.hidden = granted;
          if (granted) {
            const reapplyRes = await requestReapplyTheme();
            store.showToast(
              reapplyRes.ok
                ? 'Site access granted. Open tabs refreshed.'
                : 'Site access granted. Reload open tabs to apply.',
              reapplyRes.ok ? 'success' : 'info',
            );
          } else {
            store.showToast('Site access was not granted.', 'info');
          }
        })
        .finally(() => {
          grantPermissionBtn.disabled = false;
        });
    });
  }

  // Flush any pending debounced keyboard-navigation commit before tab/page closes,
  // clean up runtime permission listeners on unload, and refresh permissions on focus.
  window.addEventListener('pagehide', (event) => {
    store.flushPendingPatch();
    if (!(event as PageTransitionEvent).persisted) {
      unsubscribePermissionListeners();
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      store.flushPendingPatch();
    } else if (document.visibilityState === 'visible') {
      void refreshHostPermissionBanner();
    }
  });

  // System color-scheme watcher & hash routing
  watchSystemColorScheme((nextPrefersDark) => {
    state.prefersDark = nextPrefersDark;
    store.syncSettingsAndRender(state.settings);
  });

  function applyHashView(): void {
    const resolved = resolveView(window.location.hash.replace(/^#/, ''));
    if (resolved && resolved !== state.activeView) {
      setActiveView(resolved);
    }
  }
  window.addEventListener('hashchange', applyHashView);

  // Initial load (no redundant GET_ADAPTERS IPC; icon pack loads lazily on #icons)
  if (inExtension) {
    if (optionsRoot) {
      optionsRoot.inert = true;
    }
    let initialSettingsSettled = false;

    // Fast-paint persisted theme directly from storage.local (~1 ms, zero SW wait)
    const fastPaintPromise = storageLocal
      .get<Record<string, unknown>>(STORAGE_KEY)
      .then((rawMap) => {
        if (!initialSettingsSettled && rawMap[STORAGE_KEY] !== undefined) {
          applySettingsTheme(
            migrateSettings(rawMap[STORAGE_KEY]),
            state.prefersDark,
          );
        }
      })
      .catch(() => {
        // Ignore storage read errors; requestSettings() / loadSettings() handles fallback.
      });

    try {
      const initPermSeq = ++permSyncSeq;
      const [settingsRes, permissionsGranted] = await Promise.all([
        requestSettings(),
        hasHostPermissions(),
      ]);
      initialSettingsSettled = true;
      void fastPaintPromise;

      const initialSettings = settingsRes.ok
        ? settingsRes.settings
        : await loadSettings();

      if (permissionBanner && initPermSeq === permSyncSeq) {
        permissionBanner.hidden = permissionsGranted;
      }

      applyHashView();
      store.syncSettingsAndRender(initialSettings, true);
    } finally {
      initialSettingsSettled = true;
      if (optionsRoot) {
        optionsRoot.inert = false;
      }
    }

    subscribeSettings((nextSettings) => {
      store.applyExternalSettings(nextSettings);
    });
  } else {
    const { settings, query } = applyStandaloneQueryOverrides(
      createDefaultSettings(),
    );
    const queryView = resolveView(query.tab);
    if (queryView) {
      setActiveView(queryView);
    } else {
      applyHashView();
    }
    store.syncSettingsAndRender(settings, true);
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    void initOptions();
  });
} else {
  void initOptions();
}
