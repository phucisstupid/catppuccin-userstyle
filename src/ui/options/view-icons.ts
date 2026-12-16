/**
 * Options View 3: File Icons
 *
 * Lazy-loaded 10-icon live preview strip, 7 Git platform switches,
 * Enable all / Disable all controls, master-OFF dimming, and custom self-hosted domains.
 */

import { MAX_CUSTOM_ICON_DOMAINS } from '../../shared/defaults';
import {
  areAllFileExplorerProvidersEnabled,
  cloneFileExplorerIconsConfig,
  countEnabledFileExplorerProviders,
  disableAllFileExplorerIcons,
  enableAllFileExplorerIcons,
  FILE_EXPLORER_PROVIDER_IDS,
  renderFileIconSvg,
  renderPackFileIconSvg,
  svgToDataUri,
} from '../../shared/file-icons';
import { FILE_EXPLORER_PROVIDERS } from '../../shared/file-icons-meta';
import { requestFileIconsPack } from '../../shared/messaging';
import { normalizeHostname } from '../../shared/storage';
import type {
  FileExplorerIconsConfig,
  FileExplorerProviderId,
  FileIconsPack,
} from '../../shared/types';
import { resolveUiFlavor } from '../shared/ui-theme';
import { byId, type OptionsStore } from './state';

interface IconPreviewRowSpec {
  readonly label: string;
  readonly iconId: string;
  readonly genericFallbackId?: string;
}

interface IconPreviewItemHandle {
  readonly spec: IconPreviewRowSpec;
  readonly item: HTMLDivElement;
  readonly img: HTMLImageElement;
}

export interface IconsViewHandle {
  render(): void;
  ensurePackLoaded(): void;
}

const LIVE_ICON_PREVIEW_SPECS: readonly IconPreviewRowSpec[] = [
  { label: 'src/', iconId: 'folder_src_open', genericFallbackId: '_folder_open' },
  { label: '.github/', iconId: 'folder_github', genericFallbackId: '_folder' },
  { label: 'index.ts', iconId: 'typescript' },
  { label: 'main.rs', iconId: 'rust' },
  { label: 'app.py', iconId: 'python' },
  { label: 'package.json', iconId: 'json' },
  { label: 'README.md', iconId: 'markdown' },
  { label: 'Dockerfile', iconId: 'docker' },
  { label: '.gitignore', iconId: 'git' },
  { label: 'ci.yml', iconId: 'yaml' },
];

const FALLBACK_PREVIEW_SVGS: Readonly<Record<string, string>> = {
  folder_src_open:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><g fill="none" stroke-linecap="round" stroke-linejoin="round"><path stroke="var(--vscode-ctp-text)" d="M1.87 8 2.56 5.26C2.67 4.81 3.07 4.5 3.53 4.5H14.47c.55 0 1 .45 1 1 0 .08-.01.16-.03.24L15.12 7M6 13.5H2a1.5 1.5 0 0 1-1.5-1.5V3.5a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v1"/><path stroke="var(--vscode-ctp-green)" d="M10.5 8.5 7.5 12l3 3.5m2-7 3 3.5-3 3.5"/></g></svg>',
  folder_github:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><g fill="none" stroke-linecap="round" stroke-linejoin="round"><path stroke="var(--vscode-ctp-text)" d="M4.5 4.5H12c.83 0 1.5.67 1.5 1.5v.5M6 13.5H2A1.5 1.5 0 0 1 .5 12V3.5a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v1"/><path stroke="var(--vscode-ctp-overlay1)" d="M10 14.9c-1.5.5-1.25-.65-2-.9m5 1.5v-1.06c0-.45-.24-.67-.5-.94 1.23-.13 2.5-.58 2.5-2.63 0-.54-.2-.97-.57-1.35.17-.46.16-.98-.04-1.43 0 0-.48-.13-1.53.58a5.4 5.4 0 0 0-2.71 0c-1.05-.71-1.53-.58-1.53-.58-.2.45-.21.97-.04 1.43-.37.38-.57.81-.57 1.35 0 2.05 1.27 2.5 2.5 2.63-.26.27-.54.58-.5.94V15.5"/></g></svg>',
  _folder_open:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><path fill="none" stroke="var(--vscode-ctp-text)" stroke-linecap="round" stroke-linejoin="round" d="m1.87 8 .7-2.74a1 1 0 01.96-.76h10.94a1 1 0 01.97 1.24l-1.75 7a1 1 0 01-.97.76H2A1.5 1.5 0 01.5 12V3.5a1 1 0 011-1h5a1 1 0 011 1v1"/></svg>',
  _folder:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><path fill="none" stroke="var(--vscode-ctp-text)" stroke-linecap="round" stroke-linejoin="round" d="M4.5 4.5H12c.83 0 1.5.67 1.5 1.5v6c0 .83-.67 1.5-1.5 1.5H2A1.5 1.5 0 01.5 12V3.5a1 1 0 011-1h5a1 1 0 011 1v1"/></svg>',
  typescript:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><g fill="none" stroke="var(--vscode-ctp-blue)" stroke-linecap="round" stroke-linejoin="round"><path d="M4 1.5h8A2.5 2.5 0 0114.5 4v8a2.5 2.5 0 01-2.5 2.5H4A2.5 2.5 0 011.5 12V4A2.5 2.5 0 014 1.5"/><path d="M12.5 8.75c0-.69-.54-1.25-1.2-1.25h-.6c-.66 0-1.2.56-1.2 1.25S10.04 10 10.7 10h.6c.66 0 1.2.56 1.2 1.25s-.54 1.25-1.2 1.25h-.6c-.66 0-1.2-.56-1.2-1.25m-3-3.75v5M5 7.5h3"/></g></svg>',
  rust:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><g fill="none" stroke="var(--vscode-ctp-peach)" stroke-linecap="round" stroke-linejoin="round"><path d="M15.5 9.5Q8 13.505.5 9.5l1-1-1-2 2-.5V4.5h2l.5-2 1.5 1 1.5-2 1.5 2 1.5-1 .5 2h2V6l2 .5-1 2z"/><path d="M6.5 7.5a1 1 0 01-1 1 1 1 0 01-1-1 1 1 0 011-1 1 1 0 011 1m5 0a1 1 0 01-1 1 1 1 0 01-1-1 1 1 0 011-1 1 1 0 011 1M4 11.02c-.67.37-1.5.98-1.5 2.23s1.22 1.22 2 1.25v-2M12 11c.67.37 1.5 1 1.5 2.25s-1.22 1.22-2 1.25v-2"/></g></svg>',
  python:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><g fill="none" stroke-linecap="round" stroke-linejoin="round"><path stroke="var(--vscode-ctp-blue)" d="M8.5 5.5h-3m6 0V3c0-.8-.7-1.5-1.5-1.5H7c-.8 0-1.5.7-1.5 1.5v2.5H3c-.8 0-1.5.7-1.5 1.5v2c0 .8.7 1.5 1.48 1.5"/><path stroke="var(--vscode-ctp-yellow)" d="M10.5 10.5h-3m-3 0V13c0 .8.7 1.5 1.5 1.5h3c.8 0 1.5-.7 1.5-1.5v-2.5H13c.8 0 1.5-.7 1.5-1.5V7c0-.8-.7-1.5-1.48-1.5H11.5c0 1.5 0 2-1 2h-2"/><path stroke="var(--vscode-ctp-blue)" d="M2.98 10.5H4.5c0-1.5 0-2 1-2h2M7.5 3.5v0"/><path stroke="var(--vscode-ctp-yellow)" d="M8.5 12.5v0"/></g></svg>',
  json:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><path fill="none" stroke="var(--vscode-ctp-yellow)" stroke-linecap="round" stroke-linejoin="round" d="M4.5 2.5H4c-.75 0-1.5.75-1.5 1.5v2c0 1.1-1 2-1.83 2 .83 0 1.83.9 1.83 2v2c0 .75.75 1.5 1.5 1.5h.5m7-11h.5c.75 0 1.5.75 1.5 1.5v2c0 1.1 1 2 1.83 2-.83 0-1.83.9-1.83 2v2c0 .74-.75 1.5-1.5 1.5h-.5m-6.5-3a.5.5 0 100-1 .5.5 0 000 1m3 0a.5.5 0 100-1 .5.5 0 000 1m3 0a.5.5 0 100-1 .5.5 0 000 1"/></svg>',
  markdown:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><path fill="none" stroke="var(--vscode-ctp-sapphire)" stroke-linecap="round" stroke-linejoin="round" d="m9.25 8.25 2.25 2.25 2.25-2.25M3.5 11V5.5l2.04 3 1.96-3V11m4-.5V5M1.65 2.5h12.7c.59 0 1.15.49 1.15 1v9c0 .51-.56 1-1.15 1H1.65c-.59 0-1.15-.49-1.15-1V3.58c0-.5.56-1.08 1.15-1.08"/></svg>',
  docker:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><path fill="none" stroke="var(--vscode-ctp-blue)" stroke-linecap="round" stroke-linejoin="round" d="M.5 8.5H11l.75-.5a5.35 5.35 0 010-3.5c1 .6 1 1.88 1.74 2 .77-.09 1.23.01 2 .52 0 0-.97 1.77-2.5 1.98-1.93 3.65-4.5 5.5-6.98 5.5C0 14.5.5 8.5.5 8.5m1 0v-2m0 0h8m-6 2v-4m0 0h4m-2-2h2m-2 6v-6m2 6v-6m2 6v-2"/></svg>',
  git:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><g fill="none" stroke-linecap="round" stroke-linejoin="round"><path stroke="var(--vscode-ctp-text)" d="M8.5 10.5a1 1 0 01-1 1 1 1 0 01-1-1 1 1 0 011-1 1 1 0 011 1m0-6a1 1 0 01-1 1 1 1 0 01-1-1 1 1 0 011-1 1 1 0 011 1m3 3a1 1 0 01-1 1 1 1 0 01-1-1 1 1 0 011-1 1 1 0 011 1m-4-2v4m-1-6-1-1m4 4-1-1"/><path stroke="var(--vscode-ctp-peach)" d="m9.06 1.06 5.88 5.88a1.5 1.5 0 010 2.12l-5.88 5.88a1.5 1.5 0 01-2.12 0L1.06 9.06a1.5 1.5 0 010-2.12l5.88-5.88a1.5 1.5 0 012.12 0"/></g></svg>',
  yaml:
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><path fill="none" stroke="var(--vscode-ctp-red)" stroke-linecap="round" stroke-linejoin="round" d="M2.5 1.5h3l3 4 3-4h3l-9 13h-3L7 8z"/></svg>',
};

export function createIconsView(store: OptionsStore): IconsViewHandle {
  const { state, inExtension } = store;

  const viewIcons = byId<HTMLElement>('view-icons');
  const enableAllIconsBtn = byId<HTMLButtonElement>('enable-all-icons-btn');
  const disableAllIconsBtn = byId<HTMLButtonElement>('disable-all-icons-btn');
  const optIconsEnabled = byId<HTMLInputElement>('opt-icons-enabled');
  const iconsPreviewGrid = byId<HTMLDivElement>('icons-preview-grid');
  const iconsProvidersGrid = byId<HTMLDivElement>('icons-providers-grid');
  const optIconsSpecificFolders = byId<HTMLInputElement>(
    'opt-icons-specific-folders',
  );
  const optIconsMonochrome = byId<HTMLInputElement>('opt-icons-monochrome');
  const iconsCustomDomainForm = byId<HTMLFormElement>('icons-custom-domain-form');
  const iconsCustomDomainInput = byId<HTMLInputElement>(
    'icons-custom-domain-input',
  );
  const iconsCustomDomainError = byId<HTMLSpanElement>(
    'icons-custom-domain-error',
  );
  const iconsCustomDomainsList = byId<HTMLDivElement>(
    'icons-custom-domains-list',
  );

  let lastIconPreviewKey = '';
  let lastCustomDomainsKey = '';
  let packLoadStarted = false;

  // Build 10 Live Icon Preview Slots once (updated in place on flavor/monochrome/folder changes)
  const iconPreviewHandles: IconPreviewItemHandle[] = [];
  {
    const frag = document.createDocumentFragment();
    for (const spec of LIVE_ICON_PREVIEW_SPECS) {
      const item = document.createElement('div');
      item.className = 'icon-preview-item';
      item.title = spec.label;

      const img = document.createElement('img');
      img.className = 'icon-preview-img';
      img.width = 16;
      img.height = 16;
      img.alt = '';

      const nameEl = document.createElement('span');
      nameEl.className = 'icon-preview-name';
      nameEl.textContent = spec.label;

      item.appendChild(img);
      item.appendChild(nameEl);
      frag.appendChild(item);
      iconPreviewHandles.push({ spec, item, img });
    }
    iconsPreviewGrid.replaceChildren(frag);
  }

  // Build 7 File-Icon Platform Rows once with 1 delegated change listener
  const providerCheckboxes = new Map<FileExplorerProviderId, HTMLInputElement>();
  {
    const frag = document.createDocumentFragment();
    for (const provider of FILE_EXPLORER_PROVIDERS) {
      const row = document.createElement('div');
      row.className = 'platform-row';

      const copy = document.createElement('div');
      copy.className = 'platform-copy';

      const nameEl = document.createElement('span');
      nameEl.className = 'row-label';
      nameEl.textContent = provider.name;

      const hostsEl = document.createElement('span');
      hostsEl.className = 'platform-hosts';
      hostsEl.textContent = provider.hosts.join(', ');

      copy.appendChild(nameEl);
      copy.appendChild(hostsEl);

      const switchLabel = document.createElement('label');
      switchLabel.className = 'opt-switch';

      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.setAttribute('role', 'switch');
      checkbox.setAttribute('aria-label', `Enable file icons on ${provider.name}`);
      checkbox.dataset.provider = provider.id;
      providerCheckboxes.set(provider.id, checkbox);

      const track = document.createElement('span');
      track.className = 'opt-switch-track';
      switchLabel.appendChild(checkbox);
      switchLabel.appendChild(track);

      row.appendChild(copy);
      row.appendChild(switchLabel);
      frag.appendChild(row);
    }
    iconsProvidersGrid.replaceChildren(frag);
  }

  function clearCustomDomainError(): void {
    iconsCustomDomainError.hidden = true;
    iconsCustomDomainError.textContent = '';
    iconsCustomDomainInput.removeAttribute('aria-invalid');
    iconsCustomDomainInput.removeAttribute('aria-describedby');
  }

  function showCustomDomainError(message: string): void {
    iconsCustomDomainError.textContent = message;
    iconsCustomDomainError.hidden = false;
    iconsCustomDomainInput.setAttribute('aria-invalid', 'true');
    iconsCustomDomainInput.setAttribute(
      'aria-describedby',
      'icons-custom-domain-error',
    );
  }

  function render(): void {
    const cfg = state.settings.fileExplorerIcons;
    const enabledProviders = countEnabledFileExplorerProviders(cfg);
    const allEnabled = areAllFileExplorerProvidersEnabled(cfg);
    const activeFlavor = resolveUiFlavor(state.settings, state.prefersDark);

    optIconsEnabled.checked = cfg.enabled;
    viewIcons.classList.toggle('is-icons-disabled', !cfg.enabled);
    enableAllIconsBtn.disabled = allEnabled;
    disableAllIconsBtn.disabled = !cfg.enabled && enabledProviders === 0;
    optIconsSpecificFolders.checked = cfg.specificFolders;
    optIconsMonochrome.checked = cfg.monochrome;

    // Update 10 preview SVGs in place only when flavor/monochrome/specificFolders/pack changed
    const previewKey = `${activeFlavor}|${cfg.monochrome ? 1 : 0}|${cfg.specificFolders ? 1 : 0}|${state.fileIconsPack ? 1 : 0}`;
    if (previewKey !== lastIconPreviewKey) {
      lastIconPreviewKey = previewKey;
      for (const handle of iconPreviewHandles) {
        const targetKey =
          !cfg.specificFolders && handle.spec.genericFallbackId
            ? handle.spec.genericFallbackId
            : handle.spec.iconId;
        const coloredSvg = state.fileIconsPack
          ? renderPackFileIconSvg(
              state.fileIconsPack,
              targetKey,
              activeFlavor,
              cfg.monochrome,
            ) ||
            renderFileIconSvg(
              FALLBACK_PREVIEW_SVGS[targetKey] ??
                FALLBACK_PREVIEW_SVGS[handle.spec.iconId] ??
                '',
              activeFlavor,
              cfg.monochrome,
            )
          : renderFileIconSvg(
              FALLBACK_PREVIEW_SVGS[targetKey] ??
                FALLBACK_PREVIEW_SVGS[handle.spec.iconId] ??
                '',
              activeFlavor,
              cfg.monochrome,
            );
        handle.item.dataset.iconKey = targetKey;
        if (coloredSvg) {
          handle.img.src = svgToDataUri(coloredSvg);
        }
      }
    }

    // Update 7 platform switches in place (0 DOM churn)
    for (const providerId of FILE_EXPLORER_PROVIDER_IDS) {
      const checkbox = providerCheckboxes.get(providerId);
      if (checkbox) {
        const nextChecked = Boolean(cfg.providers[providerId]);
        if (checkbox.checked !== nextChecked) {
          checkbox.checked = nextChecked;
        }
      }
    }

    // Rebuild self-hosted domain chips only when list actually changed
    const domainsKey = cfg.customDomains.join('\0');
    if (domainsKey !== lastCustomDomainsKey) {
      const activeEl = document.activeElement;
      let focusedDomain: string | null = null;
      let focusedIdx = -1;
      if (
        activeEl instanceof HTMLElement &&
        iconsCustomDomainsList.contains(activeEl)
      ) {
        focusedDomain = activeEl.dataset.domain ?? null;
        const prevButtons = Array.from(
          iconsCustomDomainsList.querySelectorAll<HTMLButtonElement>(
            '.domain-chip-remove',
          ),
        );
        focusedIdx = prevButtons.indexOf(activeEl as HTMLButtonElement);
      }

      lastCustomDomainsKey = domainsKey;
      const domainsFrag = document.createDocumentFragment();
      const nextButtons: HTMLButtonElement[] = [];
      for (const domain of cfg.customDomains) {
        const chip = document.createElement('span');
        chip.className = 'domain-chip';

        const label = document.createElement('span');
        label.textContent = domain;

        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'domain-chip-remove';
        removeBtn.dataset.domain = domain;
        removeBtn.setAttribute('aria-label', `Remove ${domain}`);
        removeBtn.textContent = '×';
        removeBtn.addEventListener('click', () => {
          const nextConfig = cloneFileExplorerIconsConfig(
            state.settings.fileExplorerIcons,
          );
          nextConfig.customDomains = nextConfig.customDomains.filter(
            (d) => d !== domain,
          );
          if (
            countEnabledFileExplorerProviders(nextConfig) === 0 &&
            nextConfig.customDomains.length === 0
          ) {
            nextConfig.enabled = false;
          }
          void (async () => {
            if (await store.commitPatch({ fileExplorerIcons: nextConfig })) {
              store.showToast(`Removed ${domain}`, 'info');
            }
          })();
        });

        chip.appendChild(label);
        chip.appendChild(removeBtn);
        domainsFrag.appendChild(chip);
        nextButtons.push(removeBtn);
      }
      iconsCustomDomainsList.replaceChildren(domainsFrag);

      // Restore keyboard focus cleanly if focus was inside the replaced chip list
      if (focusedDomain !== null || focusedIdx !== -1) {
        const sameBtn = focusedDomain
          ? nextButtons.find((btn) => btn.dataset.domain === focusedDomain)
          : undefined;
        if (sameBtn) {
          sameBtn.focus();
        } else if (nextButtons.length > 0) {
          const nextIdx = Math.min(Math.max(focusedIdx, 0), nextButtons.length - 1);
          nextButtons[nextIdx]!.focus();
        } else {
          iconsCustomDomainInput.focus();
        }
      }
    }
  }

  /**
   * Lazily fetch the full 656-icon pack ONLY when the user visits the File Icons view.
   * Resets `packLoadStarted` on failure so revisiting retries cleanly.
   */
  function ensurePackLoaded(): void {
    if (packLoadStarted || state.fileIconsPack) {
      return;
    }
    packLoadStarted = true;

    void (async () => {
      try {
        if (inExtension) {
          const res = await requestFileIconsPack();
          if (res.ok && res.pack) {
            state.fileIconsPack = res.pack;
            render();
            return;
          }
          packLoadStarted = false;
          return;
        }

        if (typeof fetch === 'function' && window.location.protocol !== 'file:') {
          const res = await fetch('../../icons-pack/file-explorer-icons.json');
          if (res.ok) {
            const parsed = (await res.json()) as FileIconsPack;
            if (parsed && parsed.icons) {
              state.fileIconsPack = parsed;
              render();
              return;
            }
          }
        }
        packLoadStarted = false;
      } catch {
        packLoadStarted = false;
        // Built-in FALLBACK_PREVIEW_SVGS renders all 10 preview icons offline.
      }
    })();
  }

  // Delegated listener for all 7 platform switches
  iconsProvidersGrid.addEventListener('change', (e) => {
    const target = e.target;
    if (!(target instanceof HTMLInputElement)) return;
    const providerId = target.dataset.provider as FileExplorerProviderId | undefined;
    if (!providerId) return;

    const nextConfig: FileExplorerIconsConfig = cloneFileExplorerIconsConfig(
      state.settings.fileExplorerIcons,
    );
    nextConfig.providers[providerId] = target.checked;
    if (target.checked) {
      nextConfig.enabled = true;
    } else if (
      countEnabledFileExplorerProviders(nextConfig) === 0 &&
      nextConfig.customDomains.length === 0
    ) {
      nextConfig.enabled = false;
    }
    void store.commitPatch({ fileExplorerIcons: nextConfig });
  });

  enableAllIconsBtn.addEventListener('click', () => {
    const nextConfig = enableAllFileExplorerIcons(state.settings.fileExplorerIcons);
    const count = state.fileIconsPack?.iconCount ?? 656;
    void (async () => {
      if (await store.commitPatch({ fileExplorerIcons: nextConfig })) {
        store.showToast(
          `Enabled all ${count} file icons across ${FILE_EXPLORER_PROVIDER_IDS.length} platforms.`,
          'success',
        );
      }
    })();
  });

  disableAllIconsBtn.addEventListener('click', () => {
    const nextConfig = disableAllFileExplorerIcons(state.settings.fileExplorerIcons);
    void (async () => {
      if (await store.commitPatch({ fileExplorerIcons: nextConfig })) {
        store.showToast('Disabled file explorer icons.', 'info');
      }
    })();
  });

  optIconsEnabled.addEventListener('change', () => {
    const current = state.settings.fileExplorerIcons;
    if (optIconsEnabled.checked) {
      const hasAnyTarget =
        countEnabledFileExplorerProviders(current) > 0 ||
        current.customDomains.length > 0;
      const nextConfig = hasAnyTarget
        ? { ...cloneFileExplorerIconsConfig(current), enabled: true }
        : enableAllFileExplorerIcons(current);
      void store.commitPatch({ fileExplorerIcons: nextConfig });
    } else {
      const nextConfig = cloneFileExplorerIconsConfig(current);
      nextConfig.enabled = false;
      void store.commitPatch({ fileExplorerIcons: nextConfig });
    }
  });

  optIconsSpecificFolders.addEventListener('change', () => {
    const nextConfig = cloneFileExplorerIconsConfig(
      state.settings.fileExplorerIcons,
    );
    nextConfig.specificFolders = optIconsSpecificFolders.checked;
    void store.commitPatch({ fileExplorerIcons: nextConfig });
  });

  optIconsMonochrome.addEventListener('change', () => {
    const nextConfig = cloneFileExplorerIconsConfig(
      state.settings.fileExplorerIcons,
    );
    nextConfig.monochrome = optIconsMonochrome.checked;
    void store.commitPatch({ fileExplorerIcons: nextConfig });
  });

  iconsCustomDomainInput.addEventListener('input', () => {
    if (!iconsCustomDomainError.hidden) {
      clearCustomDomainError();
    }
  });

  iconsCustomDomainForm.addEventListener('submit', (e) => {
    e.preventDefault();
    clearCustomDomainError();
    const normalized = normalizeHostname(iconsCustomDomainInput.value);
    if (!normalized) {
      showCustomDomainError('Enter a valid hostname such as git.company.com.');
      iconsCustomDomainInput.focus();
      return;
    }

    const nextConfig = cloneFileExplorerIconsConfig(
      state.settings.fileExplorerIcons,
    );
    if (nextConfig.customDomains.includes(normalized)) {
      showCustomDomainError(`${normalized} is already added.`);
      iconsCustomDomainInput.focus();
      return;
    }

    if (nextConfig.customDomains.length >= MAX_CUSTOM_ICON_DOMAINS) {
      showCustomDomainError(
        `Maximum of ${MAX_CUSTOM_ICON_DOMAINS} custom domains reached.`,
      );
      iconsCustomDomainInput.focus();
      return;
    }

    nextConfig.customDomains.push(normalized);
    nextConfig.enabled = true;
    void (async () => {
      if (await store.commitPatch({ fileExplorerIcons: nextConfig })) {
        iconsCustomDomainInput.value = '';
        store.showToast(`Added ${normalized}`, 'success');
      }
    })();
  });

  return { render, ensurePackLoaded };
}
