/**
 * Standalone Preview Fixtures & Fallback Diagnostics for Popup
 *
 * All preview site fixtures are gated behind `__STANDALONE_PREVIEW__` so
 * production builds tree-shake 100% of fixture metadata out of `popup.js`.
 */

import { matchFileExplorerProvider } from '../../shared/file-icons';
import {
  normalizeHostname,
  resolveEffectiveConfig,
} from '../../shared/storage-light';
import type { ActiveEngine, PageDiagnostics } from '../../shared/types';
import type { PopupState } from './state';

interface StandaloneSiteFixture {
  readonly id: string;
  readonly name: string;
  readonly matchedNames?: readonly string[];
  readonly upstreamRef?: string;
  readonly caveat?: string;
}

function getStandaloneSiteFixture(hostname: string): StandaloneSiteFixture | null {
  if (!(typeof __STANDALONE_PREVIEW__ !== 'undefined' && __STANDALONE_PREVIEW__)) {
    return null;
  }
  const fixtures: Readonly<Record<string, StandaloneSiteFixture>> = {
    'github.com': { id: 'github', name: 'GitHub' },
    'gist.github.com': { id: 'github', name: 'GitHub' },
    'youtube.com': {
      id: 'youtube',
      name: 'YouTube',
      upstreamRef: 'PR #2341 + 2026 v2_0 Fix',
    },
    'm.youtube.com': {
      id: 'youtube',
      name: 'YouTube',
      upstreamRef: 'PR #2341 + 2026 v2_0 Fix',
    },
    'twitch.tv': {
      id: 'twitch',
      name: 'Twitch',
      matchedNames: ['Twitch', '7TV (Twitch Overlay)'],
    },
    'open.spotify.com': {
      id: 'spotify-web',
      name: 'Spotify Web',
    },
    'mail.google.com': {
      id: 'gmail',
      name: 'Gmail',
    },
    'reddit.com': { id: 'reddit', name: 'Reddit' },
    'google.com': {
      id: 'google',
      name: 'Google Search',
      caveat:
        'Core search and account menus themed cleanly; some obfuscated widgets tracked upstream (#2262).',
    },
    'discord.com': { id: 'discord', name: 'Discord' },
    'gitlab.com': { id: 'gitlab', name: 'GitLab' },
    'chatgpt.com': { id: 'chatgpt', name: 'ChatGPT' },
    'x.com': { id: 'twitter', name: 'X / Twitter' },
    'twitter.com': { id: 'twitter', name: 'X / Twitter' },
    'wikipedia.org': { id: 'wikipedia', name: 'Wikipedia' },
  };
  const host = normalizeHostname(hostname).replace(/^www\./, '');
  if (!host) return null;
  if (Object.prototype.hasOwnProperty.call(fixtures, host)) {
    return fixtures[host] ?? null;
  }
  const parts = host.split('.');
  for (let i = 1; i <= parts.length - 2; i++) {
    const parent = parts.slice(i).join('.');
    if (Object.prototype.hasOwnProperty.call(fixtures, parent)) {
      return fixtures[parent] ?? null;
    }
  }
  return null;
}

export function computeMockDiagnostics(state: PopupState): PageDiagnostics | null {
  if (!state.hostname) return null;

  const effective = resolveEffectiveConfig(
    state.settings,
    state.hostname,
    state.prefersDark,
  );
  const hasDevFixtures =
    typeof __STANDALONE_PREVIEW__ !== 'undefined' && __STANDALONE_PREVIEW__;
  const fixture = hasDevFixtures ? getStandaloneSiteFixture(state.hostname) : null;
  const disabled = new Set(effective.disabledAdapters.map((id) => id.toLowerCase()));
  const matched = fixture && !disabled.has(fixture.id) ? fixture : null;

  let activeEngine: ActiveEngine = 'off';
  let adapterId: string | null = null;
  let adapterName: string | null = null;
  let matchedStyleIds: string[] = [];
  let matchedStyleNames: string[] | undefined;
  let adapterUpstreamRef: string | undefined;
  let adapterCaveat: string | undefined;

  if (effective.enabled) {
    const forced =
      state.standaloneQuery.engine && effective.mode === 'auto'
        ? state.standaloneQuery.engine
        : null;

    if (forced === 'off' || effective.mode === 'off') {
      activeEngine = 'off';
    } else if (
      (forced === 'curated' || effective.mode === 'curated' || effective.mode === 'auto') &&
      forced !== 'adaptive' &&
      (hasDevFixtures ? Boolean(matched) : true)
    ) {
      activeEngine = 'curated';
      adapterId = matched?.id ?? null;
      adapterName = matched?.name ?? null;
      if (matched) {
        matchedStyleIds =
          matched.id === 'twitch' ? ['twitch', 'seventv-twitch'] : [matched.id];
        matchedStyleNames = matched.matchedNames
          ? [...matched.matchedNames]
          : [matched.name];
        adapterUpstreamRef = matched.upstreamRef;
        adapterCaveat = matched.caveat;
      }
    } else if (
      forced === 'adaptive' ||
      effective.mode === 'adaptive' ||
      (effective.mode === 'auto' && effective.adaptiveFallback)
    ) {
      activeEngine = 'adaptive';
    }
  }

  const matchedIconProvider = effective.enabled
    ? matchFileExplorerProvider(state.hostname, state.settings.fileExplorerIcons)
    : null;

  return {
    hostname: state.hostname,
    enabled: effective.enabled && activeEngine !== 'off',
    activeEngine,
    adapterId,
    adapterName,
    matchedStyleIds,
    matchedStyleNames,
    adapterUpstreamRef,
    adapterCaveat,
    fileIconsProvider: matchedIconProvider,
    fileIconsCount: matchedIconProvider ? 42 : 0,
    flavor: effective.flavor,
    accent: effective.accent,
    injectionMs: 1.4,
    styleBytes: 19200,
    adaptiveNodesStyled: 0,
  };
}

export function deriveExtensionFallbackDiagnostics(
  state: PopupState,
): PageDiagnostics | null {
  if (!state.hostname) return null;
  const effective = resolveEffectiveConfig(
    state.settings,
    state.hostname,
    state.prefersDark,
  );
  const activeEngine: ActiveEngine = !effective.enabled
    ? 'off'
    : effective.mode === 'adaptive'
      ? 'adaptive'
      : effective.mode === 'curated'
        ? 'curated'
        : effective.adaptiveFallback
          ? 'adaptive'
          : 'off';

  return {
    hostname: state.hostname,
    enabled: effective.enabled && activeEngine !== 'off',
    activeEngine,
    adapterId: null,
    adapterName: null,
    flavor: effective.flavor,
    accent: effective.accent,
    injectionMs: 0,
    styleBytes: 0,
    adaptiveNodesStyled: 0,
  };
}
