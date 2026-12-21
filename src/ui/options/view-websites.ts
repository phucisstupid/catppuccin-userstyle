/**
 * Options View 2: Websites
 *
 * Per-site custom rules editor & list + zero-allocation in-place filtered
 * list of all 129 built-in site themes (+ 7TV overlay).
 */

import {
  createDefaultSiteRule,
  MAX_CUSTOM_CSS_BYTES,
} from '../../shared/defaults';
import { ACCENT_IDS, PALETTES } from '../../shared/palette';
import { normalizeHostname } from '../../shared/storage';
import type {
  AccentId,
  AdapterCategory,
  EngineMode,
  FlavorId,
  SiteAdapterMetadata,
  SiteRule,
} from '../../shared/types';
import {
  byId,
  formatByteCounter,
  populateFlavorSelect,
  TEXT_ENCODER,
  type OptionsStore,
} from './state';

const CATEGORY_LABELS: Readonly<Record<AdapterCategory | 'all', string>> = {
  all: 'All categories',
  code: 'Code',
  social: 'Social',
  media: 'Media',
  search: 'Search',
  knowledge: 'Knowledge',
  ai: 'AI',
  productivity: 'Productivity',
  other: 'Other',
};

const MODE_LABELS: Readonly<Record<EngineMode, string>> = {
  auto: 'Automatic',
  curated: 'Built-in theme',
  adaptive: 'Auto-theme',
  off: 'Off',
};

interface WebsiteRowHandle {
  readonly id: string;
  readonly category: AdapterCategory;
  readonly isOverlay: boolean;
  readonly haystack: string;
  readonly row: HTMLDivElement;
  readonly checkbox: HTMLInputElement;
  visible: boolean;
  enabled: boolean;
}

export interface WebsitesViewHandle {
  renderWebsites(): void;
  renderSiteRules(): void;
  closeRuleEditor(restoreFocus?: boolean): void;
  isRuleEditorOpen(): boolean;
}

function formatHostsSummary(hosts: readonly string[]): {
  text: string;
  title: string;
} {
  if (hosts.length <= 2) {
    const joined = hosts.join(', ');
    return { text: joined, title: joined };
  }
  return {
    text: `${hosts[0]}, ${hosts[1]} +${hosts.length - 2}`,
    title: hosts.join(', '),
  };
}

function populateAccentSelect(select: HTMLSelectElement): void {
  select.textContent = '';
  const defOpt = document.createElement('option');
  defOpt.value = '';
  defOpt.textContent = 'Default';
  select.appendChild(defOpt);
  for (const accentId of ACCENT_IDS) {
    const opt = document.createElement('option');
    opt.value = accentId;
    opt.textContent = PALETTES.mocha.colors[accentId].name;
    select.appendChild(opt);
  }
}

export function createWebsitesView(store: OptionsStore): WebsitesViewHandle {
  const { state } = store;

  const addRuleBtn = byId<HTMLButtonElement>('add-rule-btn');
  const ruleEditorForm = byId<HTMLFormElement>('rule-editor-form');
  const ruleEditorHeading = byId<HTMLSpanElement>('rule-editor-heading');
  const ruleCancelBtn = byId<HTMLButtonElement>('rule-cancel-btn');
  const ruleSaveBtn = byId<HTMLButtonElement>('rule-save-btn');
  const ruleHostnameInput = byId<HTMLInputElement>('rule-hostname');
  const ruleHostnameError = byId<HTMLSpanElement>('rule-hostname-error');
  const ruleModeSelect = byId<HTMLSelectElement>('rule-mode');
  const ruleFlavorSelect = byId<HTMLSelectElement>('rule-flavor');
  const ruleAccentSelect = byId<HTMLSelectElement>('rule-accent');
  const ruleEnabledInput = byId<HTMLInputElement>('rule-enabled');
  const ruleCustomCssInput = byId<HTMLTextAreaElement>('rule-custom-css');
  const ruleCssBytes = byId<HTMLSpanElement>('rule-css-bytes');
  const ruleCssError = byId<HTMLSpanElement>('rule-css-error');
  const rulesList = byId<HTMLDivElement>('rules-list');
  const rulesEmpty = byId<HTMLDivElement>('rules-empty');

  const optAdaptiveFallback = byId<HTMLInputElement>('opt-adaptive-fallback');
  const websitesCountMeta = byId<HTMLSpanElement>('websites-count-meta');
  const enableAllAdaptersBtn = byId<HTMLButtonElement>('enable-all-adapters-btn');
  const adapterSearchInput = byId<HTMLInputElement>('adapter-search');
  const adapterCategorySelect = byId<HTMLSelectElement>('adapter-category-select');
  const adaptersGrid = byId<HTMLDivElement>('adapters-grid');
  const adaptersEmpty = byId<HTMLDivElement>('adapters-empty');
  const clearAdapterFilterBtn = byId<HTMLButtonElement>('clear-adapter-filter-btn');

  populateFlavorSelect(ruleFlavorSelect, true);
  populateAccentSelect(ruleAccentSelect);

  // In-place mounted website rows (mounted ONCE, 0 allocations on keystroke)
  let mountedAdaptersRef: readonly SiteAdapterMetadata[] | null = null;
  let websiteRows: WebsiteRowHandle[] = [];
  let cachedPrimaryCount = 0;
  let lastSelectAdaptersRef: readonly SiteAdapterMetadata[] | null = null;
  let lastSelectDisabledCount = -1;
  let lastVisibleWebsiteRow: HTMLDivElement | null = null;
  let lastRuleMode: EngineMode = 'auto';
  let ruleSaveInFlight = false;
  let ruleEditorSession = 0;

  function ensureWebsiteRowsMounted(): void {
    if (mountedAdaptersRef === state.adapters) {
      return;
    }
    mountedAdaptersRef = state.adapters;
    let overlayCount = 0;
    const handles: WebsiteRowHandle[] = [];
    const frag = document.createDocumentFragment();

    for (const adapter of state.adapters) {
      if (adapter.overlayOnly) overlayCount++;

      const row = document.createElement('div');
      row.className = 'website-row';

      const main = document.createElement('div');
      main.className = 'website-main';

      const headline = document.createElement('div');
      headline.className = 'website-headline';

      const nameEl = document.createElement('span');
      nameEl.className = 'website-name';
      nameEl.textContent = adapter.name;
      headline.appendChild(nameEl);

      if (adapter.hosts.length > 0) {
        const { text, title } = formatHostsSummary(adapter.hosts);
        const domainsEl = document.createElement('span');
        domainsEl.className = 'website-domains';
        domainsEl.textContent = text;
        domainsEl.title = title;
        headline.appendChild(domainsEl);
      }

      main.appendChild(headline);

      if (adapter.caveat) {
        const caveatEl = document.createElement('span');
        caveatEl.className = 'website-caveat';
        caveatEl.textContent = adapter.caveat;
        main.appendChild(caveatEl);
      }

      const switchLabel = document.createElement('label');
      switchLabel.className = 'opt-switch';

      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.setAttribute('role', 'switch');
      checkbox.setAttribute('aria-label', `Enable theme for ${adapter.name}`);
      checkbox.checked = true;
      checkbox.dataset.adapterId = adapter.id;

      const track = document.createElement('span');
      track.className = 'opt-switch-track';
      switchLabel.appendChild(checkbox);
      switchLabel.appendChild(track);

      row.appendChild(main);
      row.appendChild(switchLabel);
      frag.appendChild(row);

      handles.push({
        id: adapter.id,
        category: adapter.category,
        isOverlay: Boolean(adapter.overlayOnly),
        haystack: [
          adapter.name,
          adapter.id,
          adapter.category,
          adapter.caveat ?? '',
          ...adapter.hosts,
        ]
          .join(' ')
          .toLowerCase(),
        row,
        checkbox,
        visible: true,
        enabled: true,
      });
    }

    cachedPrimaryCount = state.adapters.length - overlayCount;
    websiteRows = handles;
    lastVisibleWebsiteRow = null;
    adapterSearchInput.placeholder = `Filter ${cachedPrimaryCount} websites…`;
    adaptersGrid.replaceChildren(frag);
  }

  function renderCategorySelect(disabledCount: number): void {
    if (state.adapterCategory === 'disabled' && disabledCount === 0) {
      state.adapterCategory = 'all';
    }

    if (
      lastSelectAdaptersRef === state.adapters &&
      lastSelectDisabledCount === disabledCount
    ) {
      if (adapterCategorySelect.value !== state.adapterCategory) {
        adapterCategorySelect.value = state.adapterCategory;
      }
      return;
    }

    lastSelectAdaptersRef = state.adapters;
    lastSelectDisabledCount = disabledCount;

    const counts = new Map<AdapterCategory | 'all', number>();
    counts.set('all', state.adapters.length);
    for (const adapter of state.adapters) {
      counts.set(adapter.category, (counts.get(adapter.category) ?? 0) + 1);
    }

    const ordered: (AdapterCategory | 'all')[] = [
      'all',
      'code',
      'social',
      'media',
      'search',
      'knowledge',
      'ai',
      'productivity',
      'other',
    ];

    const frag = document.createDocumentFragment();
    for (const cat of ordered) {
      const count = counts.get(cat) ?? 0;
      if (cat !== 'all' && count === 0) continue;
      const opt = document.createElement('option');
      opt.value = cat;
      opt.textContent =
        cat === 'all'
          ? CATEGORY_LABELS.all
          : `${CATEGORY_LABELS[cat]} (${count})`;
      frag.appendChild(opt);
    }
    if (disabledCount > 0) {
      const opt = document.createElement('option');
      opt.value = 'disabled';
      opt.textContent = `Disabled (${disabledCount})`;
      frag.appendChild(opt);
    }

    adapterCategorySelect.replaceChildren(frag);
    adapterCategorySelect.value = state.adapterCategory;
  }

  function renderWebsites(): void {
    ensureWebsiteRowsMounted();
    optAdaptiveFallback.checked = state.settings.adaptiveFallback;

    const disabledSet = new Set(state.settings.disabledAdapters);
    const totalCount = websiteRows.length;
    let disabledCount = 0;
    let disabledPrimaryCount = 0;
    for (let i = 0; i < totalCount; i++) {
      const handle = websiteRows[i]!;
      if (disabledSet.has(handle.id)) {
        disabledCount++;
        if (!handle.isOverlay) disabledPrimaryCount++;
      }
    }

    renderCategorySelect(disabledCount);

    websitesCountMeta.textContent =
      disabledPrimaryCount > 0
        ? `${cachedPrimaryCount - disabledPrimaryCount} of ${cachedPrimaryCount} enabled`
        : disabledCount > 0
          ? `${cachedPrimaryCount} sites · ${disabledCount} overlay off`
          : `${cachedPrimaryCount} sites`;
    enableAllAdaptersBtn.hidden = disabledCount === 0;

    const query = state.adapterQuery.trim().toLowerCase();
    const category = state.adapterCategory;
    let visibleCount = 0;
    let nextLastVisible: HTMLDivElement | null = null;

    // Zero-allocation in-place visibility & state sync
    for (let i = 0; i < totalCount; i++) {
      const handle = websiteRows[i]!;
      const isEnabled = !disabledSet.has(handle.id);

      let isVisible = true;
      if (category === 'disabled') {
        isVisible = !isEnabled;
      } else if (category !== 'all' && handle.category !== category) {
        isVisible = false;
      }
      if (isVisible && query && !handle.haystack.includes(query)) {
        isVisible = false;
      }

      if (handle.visible !== isVisible) {
        handle.visible = isVisible;
        handle.row.hidden = !isVisible;
      }
      if (handle.enabled !== isEnabled) {
        handle.enabled = isEnabled;
        handle.row.classList.toggle('is-disabled', !isEnabled);
        handle.checkbox.checked = isEnabled;
      }

      if (isVisible) {
        visibleCount++;
        nextLastVisible = handle.row;
      }
    }

    if (lastVisibleWebsiteRow !== nextLastVisible) {
      lastVisibleWebsiteRow?.classList.remove('is-last-visible');
      nextLastVisible?.classList.add('is-last-visible');
      lastVisibleWebsiteRow = nextLastVisible;
    }

    adaptersEmpty.hidden = visibleCount > 0;
  }

  function clearRuleHostnameError(): void {
    ruleHostnameError.hidden = true;
    ruleHostnameError.textContent = '';
    ruleHostnameInput.removeAttribute('aria-invalid');
    ruleHostnameInput.removeAttribute('aria-describedby');
  }

  function showRuleHostnameError(message: string): void {
    ruleHostnameError.textContent = message;
    ruleHostnameError.hidden = false;
    ruleHostnameInput.setAttribute('aria-invalid', 'true');
    ruleHostnameInput.setAttribute('aria-describedby', 'rule-hostname-error');
  }

  function clearRuleCssError(): void {
    ruleCssError.hidden = true;
    ruleCssError.textContent = '';
    ruleCustomCssInput.removeAttribute('aria-invalid');
    ruleCustomCssInput.removeAttribute('aria-describedby');
  }

  function showRuleCssError(message: string): void {
    ruleCssError.textContent = message;
    ruleCssError.hidden = false;
    ruleCustomCssInput.setAttribute('aria-invalid', 'true');
    ruleCustomCssInput.setAttribute('aria-describedby', 'rule-css-error');
  }

  function openRuleEditor(existingRule?: SiteRule): void {
    ruleEditorSession++;
    clearRuleHostnameError();
    clearRuleCssError();

    if (existingRule) {
      state.editingRuleHost = existingRule.hostname;
      ruleEditorHeading.textContent = `Edit ${existingRule.hostname}`;
      ruleHostnameInput.value = existingRule.hostname;
      ruleHostnameInput.disabled = true;
      ruleModeSelect.value = existingRule.mode;
      lastRuleMode = existingRule.mode;
      ruleFlavorSelect.value = existingRule.flavor ?? '';
      ruleAccentSelect.value = existingRule.accent ?? '';
      ruleEnabledInput.checked =
        existingRule.enabled && existingRule.mode !== 'off';
      ruleCustomCssInput.value = existingRule.customCss ?? '';
    } else {
      state.editingRuleHost = null;
      ruleEditorHeading.textContent = 'Add website rule';
      ruleHostnameInput.value = '';
      ruleHostnameInput.disabled = false;
      ruleModeSelect.value = 'auto';
      lastRuleMode = 'auto';
      ruleFlavorSelect.value = '';
      ruleAccentSelect.value = '';
      ruleEnabledInput.checked = true;
      ruleCustomCssInput.value = '';
    }

    ruleCssBytes.textContent = formatByteCounter(ruleCustomCssInput.value);
    ruleEditorForm.hidden = false;
    addRuleBtn.setAttribute('aria-expanded', 'true');
    if (existingRule) {
      ruleModeSelect.focus();
    } else {
      ruleHostnameInput.focus();
    }
  }

  function closeRuleEditor(restoreFocus = false): void {
    ruleEditorSession++;
    state.editingRuleHost = null;
    ruleEditorForm.hidden = true;
    addRuleBtn.setAttribute('aria-expanded', 'false');
    clearRuleHostnameError();
    clearRuleCssError();
    if (restoreFocus) {
      addRuleBtn.focus();
    }
  }

  type RuleControlRole = 'edit' | 'remove' | 'switch';
  interface RenderedRuleControls {
    readonly hostname: string;
    readonly edit: HTMLButtonElement;
    readonly remove: HTMLButtonElement;
    readonly switch: HTMLInputElement;
  }

  const renderedRuleControls = new Map<string, RenderedRuleControls>();

  function renderSiteRules(): void {
    const activeEl = document.activeElement;
    let focusedHost: string | null = null;
    let focusedControl: RuleControlRole | null = null;
    let focusedRowIdx = -1;
    if (activeEl instanceof HTMLElement && rulesList.contains(activeEl)) {
      focusedHost = activeEl.dataset.ruleHost ?? null;
      const role = activeEl.dataset.ruleControl;
      if (role === 'edit' || role === 'remove' || role === 'switch') {
        focusedControl = role;
      }
      let focusedRow: Element | null = activeEl;
      while (focusedRow && focusedRow.parentElement !== rulesList) {
        focusedRow = focusedRow.parentElement;
      }
      if (focusedRow) {
        focusedRowIdx = Array.from(rulesList.children).indexOf(focusedRow);
      }
    }

    const rules = Object.values(state.settings.siteRules).sort((a, b) =>
      a.hostname.localeCompare(b.hostname),
    );

    rulesEmpty.hidden = rules.length > 0;
    renderedRuleControls.clear();
    const renderedRows: RenderedRuleControls[] = [];
    const frag = document.createDocumentFragment();

    for (const rule of rules) {
      const isRuleDisabled = !rule.enabled || rule.mode === 'off';
      const row = document.createElement('div');
      row.className = isRuleDisabled ? 'setting-row is-disabled' : 'setting-row';
      row.dataset.ruleHost = rule.hostname;

      const copy = document.createElement('div');
      copy.className = 'row-copy';

      const hostEl = document.createElement('span');
      hostEl.className = 'row-label mono';
      hostEl.textContent = rule.hostname;
      copy.appendChild(hostEl);

      const summaryParts: string[] = [MODE_LABELS[rule.mode]];
      if (!rule.enabled && rule.mode !== 'off') summaryParts.push('Disabled');
      if (rule.flavor) summaryParts.push(PALETTES[rule.flavor].name);
      if (rule.accent) summaryParts.push(PALETTES.mocha.colors[rule.accent].name);
      if (rule.customCss) summaryParts.push('Custom CSS');

      const summaryEl = document.createElement('span');
      summaryEl.className = 'rule-row-summary';
      summaryEl.textContent = summaryParts.join(' · ');
      copy.appendChild(summaryEl);

      const actions = document.createElement('div');
      actions.className = 'row-actions';

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'link-btn link-btn--muted';
      editBtn.textContent = 'Edit';
      editBtn.dataset.ruleHost = rule.hostname;
      editBtn.dataset.ruleControl = 'edit';
      editBtn.setAttribute('aria-label', `Edit rule for ${rule.hostname}`);
      editBtn.addEventListener('click', () => openRuleEditor(rule));

      const deleteBtn = document.createElement('button');
      deleteBtn.type = 'button';
      deleteBtn.className = 'link-btn link-btn--danger';
      deleteBtn.textContent = 'Remove';
      deleteBtn.dataset.ruleHost = rule.hostname;
      deleteBtn.dataset.ruleControl = 'remove';
      deleteBtn.setAttribute('aria-label', `Remove rule for ${rule.hostname}`);
      deleteBtn.addEventListener('click', () => {
        if (state.editingRuleHost === rule.hostname) {
          closeRuleEditor();
        }
        void (async () => {
          if (await store.commitRemoveSiteRule(rule.hostname)) {
            store.showToast(`Removed rule for ${rule.hostname}`, 'info');
          }
        })();
      });

      const switchLabel = document.createElement('label');
      switchLabel.className = 'opt-switch';

      const toggleInput = document.createElement('input');
      toggleInput.type = 'checkbox';
      toggleInput.dataset.ruleHost = rule.hostname;
      toggleInput.dataset.ruleControl = 'switch';
      toggleInput.setAttribute('role', 'switch');
      toggleInput.setAttribute('aria-label', `Enable rule for ${rule.hostname}`);
      toggleInput.checked = rule.enabled && rule.mode !== 'off';
      toggleInput.addEventListener('change', () => {
        const updatedRule: SiteRule = {
          ...rule,
          enabled: toggleInput.checked,
          mode: toggleInput.checked && rule.mode === 'off' ? 'auto' : rule.mode,
        };
        void store.commitUpsertSiteRule(rule.hostname, updatedRule);
      });

      const track = document.createElement('span');
      track.className = 'opt-switch-track';
      switchLabel.appendChild(toggleInput);
      switchLabel.appendChild(track);

      actions.appendChild(editBtn);
      actions.appendChild(deleteBtn);
      actions.appendChild(switchLabel);

      row.appendChild(copy);
      row.appendChild(actions);
      frag.appendChild(row);

      const controls: RenderedRuleControls = {
        hostname: rule.hostname,
        edit: editBtn,
        remove: deleteBtn,
        switch: toggleInput,
      };
      renderedRuleControls.set(rule.hostname, controls);
      renderedRows.push(controls);
    }

    rulesList.replaceChildren(frag);

    // Restore keyboard focus cleanly if focus was inside the replaced list
    if (focusedHost !== null || focusedRowIdx !== -1) {
      const role: RuleControlRole = focusedControl ?? 'remove';
      const sameRow = focusedHost ? renderedRuleControls.get(focusedHost) : undefined;
      if (sameRow) {
        sameRow[role].focus();
      } else if (renderedRows.length > 0) {
        const nextIdx = Math.min(Math.max(focusedRowIdx, 0), renderedRows.length - 1);
        renderedRows[nextIdx]![role].focus();
      } else {
        addRuleBtn.focus();
      }
    }
  }

  // All-websites auto-theme toggle (off by default — list-only theming)
  optAdaptiveFallback.addEventListener('change', () => {
    void store.commitPatch({ adaptiveFallback: optAdaptiveFallback.checked });
  });

  // Single delegated listener for all built-in website switches
  adaptersGrid.addEventListener('change', (e) => {
    const target = e.target;
    if (!(target instanceof HTMLInputElement)) return;
    const adapterId = target.dataset.adapterId;
    if (!adapterId) return;

    const nextDisabled = new Set(state.settings.disabledAdapters);
    if (target.checked) {
      nextDisabled.delete(adapterId);
    } else {
      nextDisabled.add(adapterId);
    }
    void store.commitPatch({ disabledAdapters: Array.from(nextDisabled) });
  });

  adapterSearchInput.addEventListener('input', () => {
    state.adapterQuery = adapterSearchInput.value;
    renderWebsites();
  });

  adapterCategorySelect.addEventListener('change', () => {
    state.adapterCategory = adapterCategorySelect.value as
      | AdapterCategory
      | 'all'
      | 'disabled';
    renderWebsites();
  });

  enableAllAdaptersBtn.addEventListener('click', () => {
    if (state.settings.disabledAdapters.length === 0) return;
    if (state.adapterCategory === 'disabled') {
      state.adapterCategory = 'all';
    }
    void (async () => {
      if (await store.commitPatch({ disabledAdapters: [] })) {
        store.showToast('Enabled all built-in site themes.', 'success');
      }
    })();
  });

  clearAdapterFilterBtn.addEventListener('click', () => {
    state.adapterQuery = '';
    state.adapterCategory = 'all';
    adapterSearchInput.value = '';
    renderWebsites();
    adapterSearchInput.focus();
  });

  // Rule Editor events
  addRuleBtn.addEventListener('click', () => {
    if (!ruleEditorForm.hidden && state.editingRuleHost === null) {
      closeRuleEditor(true);
    } else {
      openRuleEditor();
    }
  });

  ruleCancelBtn.addEventListener('click', () => {
    closeRuleEditor(true);
  });

  ruleHostnameInput.addEventListener('input', () => {
    if (!ruleHostnameError.hidden) {
      clearRuleHostnameError();
    }
  });

  ruleModeSelect.addEventListener('change', () => {
    const nextMode = ruleModeSelect.value as EngineMode;
    if (nextMode === 'off') {
      ruleEnabledInput.checked = false;
    } else if (lastRuleMode === 'off') {
      ruleEnabledInput.checked = true;
    }
    lastRuleMode = nextMode;
  });

  ruleEnabledInput.addEventListener('change', () => {
    if (ruleEnabledInput.checked && ruleModeSelect.value === 'off') {
      ruleModeSelect.value = 'auto';
      lastRuleMode = 'auto';
    }
  });

  ruleCustomCssInput.addEventListener('input', () => {
    ruleCssBytes.textContent = formatByteCounter(ruleCustomCssInput.value);
    if (!ruleCssError.hidden) {
      clearRuleCssError();
    }
  });

  ruleEditorForm.addEventListener('submit', (e) => {
    e.preventDefault();
    if (ruleSaveInFlight) {
      return;
    }
    clearRuleHostnameError();
    clearRuleCssError();

    const rawHost = state.editingRuleHost ?? ruleHostnameInput.value;
    const normalizedHost = normalizeHostname(rawHost);

    if (!normalizedHost) {
      showRuleHostnameError('Enter a valid domain such as github.com.');
      ruleHostnameInput.focus();
      return;
    }

    if (
      state.editingRuleHost === null &&
      Object.prototype.hasOwnProperty.call(
        state.settings.siteRules,
        normalizedHost,
      )
    ) {
      showRuleHostnameError(
        `${normalizedHost} already has a rule — edit it instead.`,
      );
      ruleHostnameInput.focus();
      return;
    }

    const rawCss = ruleCustomCssInput.value;
    const cssBytes = TEXT_ENCODER.encode(rawCss).byteLength;
    if (cssBytes > MAX_CUSTOM_CSS_BYTES) {
      showRuleCssError('Custom CSS exceeds the 64 KB limit.');
      ruleCustomCssInput.focus();
      return;
    }

    const mode = ruleModeSelect.value as EngineMode;
    const flavor = (ruleFlavorSelect.value || undefined) as FlavorId | undefined;
    const accent = (ruleAccentSelect.value || undefined) as AccentId | undefined;
    const customCss = rawCss.trim() ? rawCss : undefined;

    const rule = createDefaultSiteRule(normalizedHost, {
      enabled: ruleEnabledInput.checked && mode !== 'off',
      mode,
      flavor,
      accent,
      customCss,
    });

    const previousHost =
      state.editingRuleHost !== null && state.editingRuleHost !== normalizedHost
        ? state.editingRuleHost
        : undefined;

    ruleSaveInFlight = true;
    ruleSaveBtn.disabled = true;
    const session = ruleEditorSession;
    void (async () => {
      try {
        const saved = await store.commitUpsertSiteRule(
          normalizedHost,
          rule,
          previousHost,
        );
        if (saved) {
          if (session === ruleEditorSession && !ruleEditorForm.hidden) {
            closeRuleEditor(false);
            const editBtn = renderedRuleControls.get(normalizedHost)?.edit;
            if (editBtn) {
              editBtn.focus();
            } else {
              addRuleBtn.focus();
            }
          }
          store.showToast(`Saved rule for ${normalizedHost}`, 'success');
        }
      } finally {
        ruleSaveInFlight = false;
        ruleSaveBtn.disabled = false;
      }
    })();
  });

  return {
    renderWebsites,
    renderSiteRules,
    closeRuleEditor,
    isRuleEditorOpen: () => !ruleEditorForm.hidden,
  };
}
