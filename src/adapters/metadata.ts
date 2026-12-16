/**
 * Lightweight curated site-adapter metadata registry.
 *
 * Combines all 128 compiled upstream `catppuccin/userstyles` entries (127 primary
 * sites including YouTube PR #2341 + 1 `seventv-twitch` overlay) with our 2
 * custom non-upstream adapters (`discord`, `gitlab`) for 130 total catalog
 * entries (129 primary sites + 1 companion overlay).
 *
 * IMPORTANT: Keep this module free of CSS strings and site CSS implementations
 * so the MV3 background worker and options UI bundles stay tiny.
 * For ultra-lightweight runtime URL matching in `content.js`, import from
 * `./matcher` instead.
 */

import type { SiteAdapterMetadata } from '../shared/types';
import { UPSTREAM_STYLE_CATALOG } from './generated/upstream-catalog';

const CUSTOM_ADAPTER_METADATA: readonly SiteAdapterMetadata[] =
  /*#__PURE__*/ Object.freeze([
    Object.freeze({
      id: 'discord',
      name: 'Discord',
      category: 'social',
      hosts: Object.freeze([
        'discord.com',
        'ptb.discord.com',
        'canary.discord.com',
      ]),
      description:
        'Custom Catppuccin theme for Discord Web (Visual Refresh & legacy tokens) across chat, sidebars, inputs, and modals.',
      supportsLight: true,
      source: 'custom',
      matchRules: Object.freeze([
        Object.freeze({ type: 'domain', value: 'discord.com' }),
      ]),
    }),
    Object.freeze({
      id: 'gitlab',
      name: 'GitLab',
      category: 'code',
      hosts: Object.freeze(['gitlab.com']),
      description:
        'Custom Catppuccin theme for GitLab using Pajamas --gl-* design tokens, merge request diffs, and syntax highlighting.',
      supportsLight: true,
      source: 'custom',
      matchRules: Object.freeze([
        Object.freeze({ type: 'domain', value: 'gitlab.com' }),
      ]),
    }),
  ]);

/**
 * Complete sorted catalog of all 130 curated entries (128 upstream + 2 custom).
 */
export const ADAPTER_METADATA: readonly SiteAdapterMetadata[] =
  /*#__PURE__*/ Object.freeze(
    [...UPSTREAM_STYLE_CATALOG, ...CUSTOM_ADAPTER_METADATA].sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    ),
  );

/**
 * Number of primary supported websites (excludes overlay-only entries like `seventv-twitch`).
 */
export const PRIMARY_SITE_COUNT: number = /*#__PURE__*/ ADAPTER_METADATA.filter(
  (entry) => !entry.overlayOnly,
).length;

let metadataById: Map<string, SiteAdapterMetadata> | null = null;

export function getAdapterMetadataById(
  id: string,
): SiteAdapterMetadata | undefined {
  if (metadataById === null) {
    metadataById = new Map(ADAPTER_METADATA.map((entry) => [entry.id, entry]));
  }
  return metadataById.get(id);
}
