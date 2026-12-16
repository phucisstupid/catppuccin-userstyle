/**
 * GitLab custom Catppuccin adapter (non-upstream).
 *
 * Maps Pajamas `--gl-*` design tokens and legacy neutral tokens with `!important`
 * specificity so late-loaded GitLab chunks cannot override authentic Catppuccin
 * `crust`/`mantle`/`base`/`surface0..2` surface layering in Latte and dark flavors.
 *
 * Strictly zero hashed selectors and zero blanket media/SVG overrides.
 */

import type { AdapterRenderContext, SiteAdapter } from '../../shared/types';
import { buildColorSchemeCss, buildTokenBlock, ctpAlpha } from '../common';
import { getAdapterMetadataById } from '../metadata';

const META = getAdapterMetadataById('gitlab')!;

const ROOT_SCOPES = [
  ':root',
  'html',
  'body',
  'html.gl-dark',
  'body.gl-dark',
  'html.gl-light',
  'body.gl-light',
  '.gl-dark',
  '.gl-light',
] as const;

function renderGitLabCss(ctx: AdapterRenderContext): string {
  const feedbackAlpha = ctx.isDark ? 0.16 : 0.14;
  const diffAlpha = ctx.isDark ? 0.16 : 0.14;
  const diffWordAlpha = ctx.isDark ? 0.3 : 0.24;

  const tokens = buildTokenBlock(
    ROOT_SCOPES,
    {
      // Pajamas --gl-* surface elevation: crust (chrome) -> mantle (sidebar/subtle) -> base (canvas) -> surface0..2
      '--gl-background-color-default': 'var(--ctp-base)',
      '--gl-background-color-subtle': 'var(--ctp-mantle)',
      '--gl-background-color-strong': 'var(--ctp-surface0)',
      '--gl-background-color-overlap': 'var(--ctp-surface0)',
      '--gl-background-color-overlay': ctpAlpha('crust', ctx.isDark ? 0.64 : 0.42),
      '--gl-background-color-section': 'var(--ctp-mantle)',
      '--gl-background-color-disabled': 'var(--ctp-surface0)',
      '--gl-background-color-heading': 'var(--ctp-mantle)',
      '--gl-card-background-color': 'var(--ctp-base)',
      '--gl-dropdown-background-color': 'var(--ctp-mantle)',
      '--gl-dropdown-option-background-color-unselected-hover': 'var(--ctp-surface0)',
      '--gl-dropdown-option-background-color-selected-default': ctpAlpha('accent', 0.16),
      '--gl-nav-sidebar-background-color': 'var(--ctp-mantle)',
      '--gl-header-background-color': 'var(--ctp-crust)',
      '--gl-table-row-background-color-hover': ctpAlpha('surface0', 0.5),

      // Pajamas --gl-* typography
      '--gl-text-color-default': 'var(--ctp-text)',
      '--gl-text-color-subtle': 'var(--ctp-subtext0)',
      '--gl-text-color-strong': 'var(--ctp-text)',
      '--gl-text-color-heading': 'var(--ctp-text)',
      '--gl-text-color-link': 'var(--ctp-link)',
      '--gl-text-color-disabled': 'var(--ctp-overlay0)',
      '--gl-text-color-danger': 'var(--ctp-red)',
      '--gl-text-color-success': 'var(--ctp-green)',
      '--gl-text-color-warning': 'var(--ctp-yellow)',
      '--gl-link-mention-text-color-default': 'var(--ctp-accent)',
      '--gl-link-mention-background-color-default': ctpAlpha('accent', 0.14),

      // Pajamas --gl-* borders & controls
      '--gl-border-color-default': 'var(--ctp-surface1)',
      '--gl-border-color-subtle': 'var(--ctp-surface0)',
      '--gl-border-color-strong': 'var(--ctp-surface2)',
      '--gl-border-color-section': 'var(--ctp-surface0)',
      '--gl-control-background-color-default': 'var(--ctp-surface0)',
      '--gl-control-background-color-disabled': 'var(--ctp-mantle)',
      '--gl-control-border-color-default': 'var(--ctp-surface1)',
      '--gl-control-border-color-hover': 'var(--ctp-surface2)',
      '--gl-control-border-color-focus': 'var(--ctp-accent)',
      '--gl-control-text-color-default': 'var(--ctp-text)',
      '--gl-control-placeholder-color': 'var(--ctp-overlay1)',
      '--gl-focus-ring-outer-color': 'var(--ctp-accent)',

      // Feedback & buttons (cohesive active accent on hover)
      '--gl-feedback-info-background-color': ctpAlpha('blue', feedbackAlpha),
      '--gl-feedback-info-text-color': 'var(--ctp-blue)',
      '--gl-feedback-success-background-color': ctpAlpha('green', feedbackAlpha),
      '--gl-feedback-success-text-color': 'var(--ctp-green)',
      '--gl-feedback-warning-background-color': ctpAlpha('yellow', feedbackAlpha),
      '--gl-feedback-warning-text-color': 'var(--ctp-yellow)',
      '--gl-feedback-danger-background-color': ctpAlpha('red', feedbackAlpha),
      '--gl-feedback-danger-text-color': 'var(--ctp-red)',
      '--gl-status-info-background-color': ctpAlpha('blue', feedbackAlpha),
      '--gl-status-info-text-color': 'var(--ctp-blue)',
      '--gl-status-info-icon-color': 'var(--ctp-blue)',
      '--gl-status-success-background-color': ctpAlpha('green', feedbackAlpha),
      '--gl-status-success-text-color': 'var(--ctp-green)',
      '--gl-status-success-icon-color': 'var(--ctp-green)',
      '--gl-status-warning-background-color': ctpAlpha('yellow', feedbackAlpha),
      '--gl-status-warning-text-color': 'var(--ctp-yellow)',
      '--gl-status-warning-icon-color': 'var(--ctp-yellow)',
      '--gl-status-danger-background-color': ctpAlpha('red', feedbackAlpha),
      '--gl-status-danger-text-color': 'var(--ctp-red)',
      '--gl-status-danger-icon-color': 'var(--ctp-red)',
      '--gl-status-neutral-background-color': 'var(--ctp-surface0)',
      '--gl-status-neutral-text-color': 'var(--ctp-subtext1)',
      '--gl-status-neutral-icon-color': 'var(--ctp-subtext0)',
      '--gl-button-confirm-primary-background-color-default': 'var(--ctp-accent)',
      '--gl-button-confirm-primary-background-color-hover': ctpAlpha('accent', 0.86),
      '--gl-button-confirm-primary-background-color-active': ctpAlpha('accent', 0.78),
      '--gl-button-confirm-primary-foreground-color-default': 'var(--ctp-accent-fg)',
      '--gl-button-default-primary-background-color-default': 'var(--ctp-surface0)',
      '--gl-button-default-primary-background-color-hover': 'var(--ctp-surface1)',
      '--gl-button-default-primary-background-color-active': 'var(--ctp-surface2)',
      '--gl-button-default-primary-foreground-color-default': 'var(--ctp-text)',
      '--gl-badge-neutral-background-color-default': 'var(--ctp-surface0)',
      '--gl-badge-neutral-text-color-default': 'var(--ctp-subtext1)',
      '--gl-badge-info-background-color-default': ctpAlpha('blue', feedbackAlpha),
      '--gl-badge-info-text-color-default': 'var(--ctp-blue)',
      '--gl-badge-success-background-color-default': ctpAlpha('green', feedbackAlpha),
      '--gl-badge-success-text-color-default': 'var(--ctp-green)',
      '--gl-badge-warning-background-color-default': ctpAlpha('yellow', feedbackAlpha),
      '--gl-badge-warning-text-color-default': 'var(--ctp-yellow)',
      '--gl-badge-danger-background-color-default': ctpAlpha('red', feedbackAlpha),
      '--gl-badge-danger-text-color-default': 'var(--ctp-red)',

      // Legacy GitLab neutral/brand tokens
      '--white': 'var(--ctp-base)',
      '--gray-10': 'var(--ctp-mantle)',
      '--gray-50': 'var(--ctp-mantle)',
      '--gray-100': 'var(--ctp-surface0)',
      '--gray-200': 'var(--ctp-surface1)',
      '--gray-300': 'var(--ctp-surface2)',
      '--gray-400': 'var(--ctp-overlay0)',
      '--gray-500': 'var(--ctp-overlay1)',
      '--gray-600': 'var(--ctp-overlay2)',
      '--gray-700': 'var(--ctp-subtext0)',
      '--gray-800': 'var(--ctp-subtext1)',
      '--gray-900': 'var(--ctp-text)',
      '--gray-950': 'var(--ctp-text)',
      '--blue-500': 'var(--ctp-accent)',
      '--blue-600': 'var(--ctp-link)',
      '--green-500': 'var(--ctp-green)',
      '--red-500': 'var(--ctp-red)',
      '--orange-500': 'var(--ctp-peach)',
    },
    true,
  );

  return `
${buildColorSchemeCss(ctx.isDark, ['html.gl-dark', 'body.gl-dark', 'html.gl-light', 'body.gl-light'], true)}
${tokens}
html,
body {
  background-color: var(--ctp-base) !important;
  color: var(--ctp-text);
}
.super-sidebar {
  background-color: var(--ctp-mantle) !important;
  border-right-color: var(--ctp-surface0) !important;
}
.diff-file,
.file-holder {
  border-color: var(--ctp-surface1);
}
.diff-file .file-title-flex-parent,
.file-holder .file-title-flex-parent {
  background-color: var(--ctp-mantle);
  border-bottom-color: var(--ctp-surface1);
}
.line_content.new,
.diff-line-num.new {
  background-color: ${ctpAlpha('green', diffAlpha)} !important;
}
.line_content.new span.idiff {
  background-color: ${ctpAlpha('green', diffWordAlpha)} !important;
}
.line_content.old,
.diff-line-num.old {
  background-color: ${ctpAlpha('red', diffAlpha)} !important;
}
.line_content.old span.idiff {
  background-color: ${ctpAlpha('red', diffWordAlpha)} !important;
}
.code.highlight,
.code.highlight pre,
.md pre {
  background-color: var(--ctp-mantle);
  color: var(--ctp-text);
  border-color: var(--ctp-surface0);
}
.md code:not(pre code) {
  background-color: var(--ctp-surface0);
  color: var(--ctp-text);
}
.code.highlight .c,
.code.highlight .c1,
.code.highlight .cm {
  color: var(--ctp-overlay2);
}
.code.highlight .k,
.code.highlight .kd,
.code.highlight .kn,
.code.highlight .kp,
.code.highlight .kr,
.code.highlight .kt {
  color: var(--ctp-mauve);
}
.code.highlight .s,
.code.highlight .s1,
.code.highlight .s2,
.code.highlight .sb {
  color: var(--ctp-green);
}
.code.highlight .m,
.code.highlight .mi,
.code.highlight .mf {
  color: var(--ctp-peach);
}
.code.highlight .nf,
.code.highlight .nc {
  color: var(--ctp-blue);
}
.code.highlight .na,
.code.highlight .nb {
  color: var(--ctp-yellow);
}
.code.highlight .nv {
  color: var(--ctp-flamingo);
}
`;
}

export const gitlabAdapter: SiteAdapter = Object.freeze({
  ...META,
  css: renderGitLabCss,
});
