/**
 * Discord Web custom Catppuccin adapter (non-upstream).
 *
 * Maps both Discord Visual Refresh (2025+) AND legacy semantic tokens with
 * `!important` root-variable specificity so late-loaded Discord chunks cannot
 * override authentic Catppuccin `crust`/`mantle`/`base`/`surface0..2` layering
 * in either Latte (light) or Frappé/Macchiato/Mocha (dark).
 *
 * Strictly zero hashed CSS-in-JS selectors and zero blanket media/SVG overrides.
 */

import type { AdapterRenderContext, SiteAdapter } from '../../shared/types';
import { buildColorSchemeCss, buildTokenBlock, ctpAlpha } from '../common';
import { getAdapterMetadataById } from '../metadata';

const META = getAdapterMetadataById('discord')!;

const ROOT_SCOPES = [
  ':root',
  'html',
  'body',
  '.theme-dark',
  '.theme-light',
  '.theme-darker',
  '.theme-midnight',
  '.visual-refresh',
  '.visual-refresh.theme-dark',
  '.visual-refresh.theme-light',
  '.visual-refresh.theme-darker',
  '.visual-refresh.theme-midnight',
  '.theme-dark.theme-darker',
  '.theme-dark.theme-midnight',
] as const;

function renderDiscordCss(ctx: AdapterRenderContext): string {
  const faintAlpha = ctx.isDark ? 0.24 : 0.22;
  const hoverAlpha = ctx.isDark ? 0.42 : 0.34;
  const activeAlpha = ctx.isDark ? 0.58 : 0.48;
  const selectedAlpha = ctx.isDark ? 0.72 : 0.58;
  const inputBg = ctx.isDark ? 'var(--ctp-crust)' : 'var(--ctp-mantle)';
  const mentionBg = ctpAlpha('accent', ctx.isDark ? 0.13 : 0.14);
  const mentionHoverBg = ctpAlpha('accent', ctx.isDark ? 0.2 : 0.22);

  const tokens = buildTokenBlock(
    ROOT_SCOPES,
    {
      // Visual Refresh (2025+) surface elevation: crust -> mantle -> base -> surface0..2
      '--background-base-lowest': 'var(--ctp-crust)',
      '--background-base-lower': 'var(--ctp-mantle)',
      '--background-base-low': 'var(--ctp-mantle)',
      '--background-base-primary': 'var(--ctp-base)',
      '--background-base-secondary': 'var(--ctp-mantle)',
      '--background-base-tertiary': 'var(--ctp-crust)',
      '--bg-base-primary': 'var(--ctp-base)',
      '--bg-base-secondary': 'var(--ctp-mantle)',
      '--bg-base-tertiary': 'var(--ctp-crust)',
      '--bg-overlay-app-frame': 'var(--ctp-crust)',
      '--bg-surface-overlay': 'var(--ctp-mantle)',
      '--bg-surface-raised': 'var(--ctp-surface0)',
      '--background-surface-lower': 'var(--ctp-mantle)',
      '--background-surface-low': 'var(--ctp-base)',
      '--background-surface-high': 'var(--ctp-surface0)',
      '--background-surface-higher': 'var(--ctp-surface1)',
      '--background-surface-highest': 'var(--ctp-surface2)',
      '--background-code': 'var(--ctp-mantle)',
      '--background-mod-faint': ctpAlpha('surface0', faintAlpha),
      '--background-mod-subtle': ctpAlpha('surface0', hoverAlpha),
      '--background-mod-normal': ctpAlpha('surface1', activeAlpha),
      '--background-mod-strong': ctpAlpha('surface1', selectedAlpha),
      '--bg-mod-faint': ctpAlpha('surface0', faintAlpha),
      '--bg-mod-subtle': ctpAlpha('surface0', hoverAlpha),
      '--bg-mod-normal': ctpAlpha('surface1', activeAlpha),
      '--bg-mod-strong': ctpAlpha('surface1', selectedAlpha),
      '--bg-backdrop': ctpAlpha('crust', 0.75),
      '--bg-brand': 'var(--ctp-accent)',
      '--chat-background': 'var(--ctp-base)',
      '--chat-background-default': 'var(--ctp-base)',
      '--chat-text-input-background': 'var(--ctp-surface0)',
      '--chat-border': 'var(--ctp-surface0)',
      '--custom-channel-members-bg': 'var(--ctp-mantle)',
      '--home-background': 'var(--ctp-base)',

      // Visual Refresh typography & borders
      '--text-default': 'var(--ctp-text)',
      '--text-primary': 'var(--ctp-text)',
      '--text-secondary': 'var(--ctp-subtext1)',
      '--text-subtle': 'var(--ctp-subtext0)',
      '--text-muted': 'var(--ctp-overlay2)',
      '--text-link': 'var(--ctp-link)',
      '--text-positive': 'var(--ctp-green)',
      '--text-warning': 'var(--ctp-yellow)',
      '--text-danger': 'var(--ctp-red)',
      '--text-feedback-positive': 'var(--ctp-green)',
      '--text-feedback-warning': 'var(--ctp-yellow)',
      '--text-feedback-critical': 'var(--ctp-red)',
      '--text-feedback-info': 'var(--ctp-blue)',
      '--text-brand': 'var(--ctp-accent)',
      '--icon-primary': 'var(--ctp-text)',
      '--icon-secondary': 'var(--ctp-subtext1)',
      '--icon-muted': 'var(--ctp-overlay2)',
      '--border-faint': ctpAlpha('surface0', 0.6),
      '--border-subtle': 'var(--ctp-surface0)',
      '--border-normal': 'var(--ctp-surface1)',
      '--border-strong': 'var(--ctp-surface2)',

      // Legacy & cross-surface compatibility tokens
      '--background-primary': 'var(--ctp-base)',
      '--background-secondary': 'var(--ctp-mantle)',
      '--background-secondary-alt': 'var(--ctp-crust)',
      '--background-tertiary': 'var(--ctp-crust)',
      '--background-floating': 'var(--ctp-mantle)',
      '--background-accent': 'var(--ctp-surface1)',
      '--background-nested-floating': 'var(--ctp-mantle)',
      '--background-mobile-primary': 'var(--ctp-base)',
      '--background-mobile-secondary': 'var(--ctp-mantle)',
      '--background-modifier-hover': ctpAlpha('surface0', hoverAlpha),
      '--background-modifier-active': ctpAlpha('surface1', activeAlpha),
      '--background-modifier-selected': ctpAlpha('surface1', selectedAlpha),
      '--background-modifier-accent': ctpAlpha('surface1', 0.55),
      '--background-mentioned': mentionBg,
      '--background-mentioned-hover': mentionHoverBg,
      '--background-message-hover': ctpAlpha('mantle', 0.55),
      '--background-message-highlight': mentionBg,
      '--background-message-highlight-hover': mentionHoverBg,
      '--channeltextarea-background': 'var(--ctp-surface0)',
      '--input-background': inputBg,
      '--input-border': 'var(--ctp-surface1)',
      '--modal-background': 'var(--ctp-base)',
      '--modal-footer-background': 'var(--ctp-mantle)',
      '--textbox-markdown-syntax': 'var(--ctp-overlay2)',
      '--text-normal': 'var(--ctp-text)',
      '--header-primary': 'var(--ctp-text)',
      '--header-secondary': 'var(--ctp-subtext1)',
      '--channels-default': 'var(--ctp-subtext0)',
      '--channel-icon': 'var(--ctp-overlay2)',
      '--interactive-normal': 'var(--ctp-subtext1)',
      '--interactive-hover': 'var(--ctp-text)',
      '--interactive-active': 'var(--ctp-text)',
      '--interactive-muted': 'var(--ctp-overlay0)',

      // Cohesive active-accent brand & button tokens
      '--brand-360': 'var(--ctp-accent)',
      '--brand-400': 'var(--ctp-accent)',
      '--brand-430': 'var(--ctp-accent)',
      '--brand-460': 'var(--ctp-accent)',
      '--brand-500': 'var(--ctp-accent)',
      '--brand-530': ctpAlpha('accent', 0.9),
      '--brand-560': ctpAlpha('accent', 0.84),
      '--brand-600': ctpAlpha('accent', 0.78),
      '--brand-experiment': 'var(--ctp-accent)',
      '--brand-experiment-500': 'var(--ctp-accent)',
      '--brand-experiment-560': ctpAlpha('accent', 0.84),
      '--brand-experiment-600': ctpAlpha('accent', 0.78),
      '--control-brand-foreground': 'var(--ctp-accent)',
      '--control-brand-foreground-new': 'var(--ctp-accent)',
      '--button-filled-brand-background': 'var(--ctp-accent)',
      '--button-filled-brand-background-hover': ctpAlpha('accent', 0.86),
      '--button-filled-brand-background-active': ctpAlpha('accent', 0.78),
      '--button-filled-brand-text': 'var(--ctp-accent-fg)',
      '--button-secondary-background': 'var(--ctp-surface0)',
      '--button-secondary-background-hover': 'var(--ctp-surface1)',
      '--button-secondary-background-active': 'var(--ctp-surface2)',
      '--mention-foreground': 'var(--ctp-accent)',
      '--mention-background': mentionBg,
      '--info-warning-foreground': 'var(--ctp-yellow)',
      '--status-positive': 'var(--ctp-green)',
      '--status-positive-background': 'var(--ctp-green)',
      '--status-warning': 'var(--ctp-yellow)',
      '--status-warning-background': 'var(--ctp-yellow)',
      '--status-danger': 'var(--ctp-red)',
      '--status-danger-background': 'var(--ctp-red)',
      '--scrollbar-thin-thumb': 'var(--ctp-surface1)',
      '--scrollbar-thin-track': 'transparent',
      '--scrollbar-auto-thumb': 'var(--ctp-surface1)',
      '--scrollbar-auto-track': 'var(--ctp-mantle)',
      '--scrollbar-auto-scrollbar-color-thumb': 'var(--ctp-surface1)',
      '--scrollbar-auto-scrollbar-color-track': 'var(--ctp-mantle)',
    },
    true,
  );

  return `
${buildColorSchemeCss(ctx.isDark, ['.theme-dark', '.theme-light', '.visual-refresh'], true)}
${tokens}
html,
body {
  background-color: var(--ctp-crust) !important;
  color: var(--ctp-text);
}
code,
pre code {
  background-color: var(--ctp-mantle);
  color: var(--ctp-text);
  border-color: var(--ctp-surface0);
}
blockquote {
  border-left-color: var(--ctp-accent);
}
`;
}

export const discordAdapter: SiteAdapter = Object.freeze({
  ...META,
  css: renderDiscordCss,
});
