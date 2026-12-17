/**
 * Real Chromium Headless Visual Verification & Screenshot Runner (Zero External Deps).
 *
 * Launches local Chromium via Chrome DevTools Protocol (CDP), serves `dist/chrome/`
 * plus realistic YouTube (PR #2341), GitHub (upstream), and Adaptive Engine v2
 * fixtures, validates DOM computed colors, pastel-tint rescue, nested landmark
 * cleanliness, media/SVG preservation, zero console/page errors, and real-browser
 * injection speed, and saves uniform full-window (1280x800) Retina screenshots.
 *
 * Run via:
 *   npx tsx tests/visual-verify.ts [outputDir]
 */

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  FILE_ICONS_ATTR,
  FILE_ICONS_OPEN_ATTR,
  PROVIDER_REPLACEMENTS,
  buildIconVariableRule,
  buildPlatformIconCss,
} from '../src/content/file-explorer-icons';
import { resolveFileIconName } from '../src/shared/file-icons';
import { instantiateStyleBundle } from '../src/shared/style-template';
import type {
  AccentId,
  CompiledStyleBundle,
  FileIconsPack,
  FlavorId,
} from '../src/shared/types';
import { CdpClient, findChromiumBinary, wait } from './cdp-helpers';

const ROOT = process.cwd();
const DIST_CHROME = path.join(ROOT, 'dist', 'chrome');
const DEFAULT_OUT_DIR = process.env.OUT_DIR ?? path.join(ROOT, '.tmp', 'visual-verify');

const VIEWPORT_WIDTH = 1280;
const VIEWPORT_HEIGHT = 800;

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

function makePhotoDataUri(palette: [string, string, string]): string {
  return `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180">
      <defs>
        <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${palette[0]}"/>
          <stop offset="65%" stop-color="${palette[1]}"/>
          <stop offset="100%" stop-color="${palette[2]}"/>
        </linearGradient>
      </defs>
      <rect width="320" height="180" fill="url(#sky)"/>
      <circle cx="242" cy="54" r="24" fill="#fef08a"/>
      <polygon points="0,180 85,82 175,180" fill="#1e293b"/>
      <polygon points="110,180 215,68 320,180" fill="#334155"/>
      <polygon points="180,180 272,102 320,180" fill="#0f172a"/>
    </svg>`,
  )}`;
}

function loadDistBundle(id: string): CompiledStyleBundle {
  return JSON.parse(
    fs.readFileSync(path.join(DIST_CHROME, 'styles', `${id}.json`), 'utf8'),
  ) as CompiledStyleBundle;
}

function loadDistFileIconsPack(): FileIconsPack {
  return JSON.parse(
    fs.readFileSync(path.join(DIST_CHROME, 'icons-pack', 'file-explorer-icons.json'), 'utf8'),
  ) as FileIconsPack;
}

/**
 * Realistic GitHub File Explorer fixture combining `dist/chrome/styles/github.json`
 * with the real 656-icon Catppuccin File Explorer Icons CSS engine (`buildPlatformIconCss`
 * + `buildIconVariableRule` + `resolveFileIconName`) across both the main repo file table
 * (`.react-directory-filename-column`) and the left side tree (`ul[aria-label="Files"]`).
 */
function buildGitHubFileIconsFixtureHtml(flavor: FlavorId, accent: AccentId): string {
  const ghBundle = loadDistBundle('github');
  const ghCss = instantiateStyleBundle(
    ghBundle,
    flavor,
    accent,
    'https://github.com/catppuccin/userstyle',
    'github.com',
  );
  const pack = loadDistFileIconsPack();
  const isLight = flavor === 'latte';

  const entries: ReadonlyArray<{
    readonly name: string;
    readonly kind: 'folder' | 'file' | 'submodule';
    readonly isOpen?: boolean;
    readonly commit: string;
    readonly age: string;
  }> = [
    { name: '.github', kind: 'folder', isOpen: false, commit: 'ci: verify 656 icons & 128 upstream styles', age: '12 minutes ago' },
    { name: 'src', kind: 'folder', isOpen: true, commit: 'feat(icons): add 7-platform SPA-safe icon engine', age: '8 minutes ago' },
    { name: 'tests', kind: 'folder', isOpen: false, commit: 'test(icons): verify all 7 platforms and Enable All UI', age: '4 minutes ago' },
    { name: 'vendor', kind: 'submodule', isOpen: false, commit: 'chore(vendor): pin catppuccin/vscode-icons v1.26.0', age: '25 minutes ago' },
    { name: '.gitignore', kind: 'file', commit: 'chore: keep compiled generated/ out of git', age: '1 hour ago' },
    { name: 'Dockerfile', kind: 'file', commit: 'build: reproducible offline icon compiler image', age: '2 hours ago' },
    { name: 'index.ts', kind: 'file', commit: 'feat(content): wire lazy GET_FILE_ICONS_PACK loader', age: '6 minutes ago' },
    { name: 'package.json', kind: 'file', commit: 'build: add compile:icons and compile:icons:verify', age: '15 minutes ago' },
    { name: 'README.md', kind: 'file', commit: 'docs: add File Explorer Icons guide & MIT notices', age: '10 minutes ago' },
    { name: 'tsconfig.json', kind: 'file', commit: 'chore: strict TypeScript config', age: '3 hours ago' },
  ];

  const usedIcons = new Set<string>();
  const taggedEntries = entries.map((e) => {
    const iconName = resolveFileIconName(pack, e.name, e.kind, {
      isOpen: false,
      specificFolders: true,
    });
    usedIcons.add(iconName);
    return { ...e, iconName };
  });

  const iconsCss = [
    buildPlatformIconCss(PROVIDER_REPLACEMENTS.github),
    ...Array.from(usedIcons).map((iconName) =>
      buildIconVariableRule(pack, iconName, flavor, false),
    ),
  ].join('\n');

  const sideTreeItems = taggedEntries
    .map((e) => {
      const openAttr = e.isOpen ? ` ${FILE_ICONS_OPEN_ATTR}="1"` : '';
      const svgCls =
        e.kind === 'folder'
          ? e.isOpen
            ? 'octicon octicon-file-directory-open-fill'
            : 'octicon octicon-file-directory-fill'
          : e.kind === 'submodule'
            ? 'octicon octicon-file-submodule'
            : 'octicon octicon-file';
      return `<li class="tree-row">
        <div class="PRIVATE_TreeView-item-content" ${FILE_ICONS_ATTR}="${e.iconName}"${openAttr}>
          <span class="PRIVATE_TreeView-item-visual">
            <svg class="${svgCls}" width="16" height="16" viewBox="0 0 16 16"><path fill="currentColor" d="M2 2h12v12H2z"/></svg>
          </span>
          <span class="PRIVATE_TreeView-item-content-text">${e.name}</span>
        </div>
      </li>`;
    })
    .join('\n');

  const tableRows = taggedEntries
    .map((e) => {
      const svgCls =
        e.kind === 'folder'
          ? 'icon-directory'
          : e.kind === 'submodule'
            ? 'octicon-file-submodule'
            : 'octicon-file';
      const aria = e.kind === 'submodule' ? ` aria-label="${e.name} (Submodule)"` : '';
      return `<tr class="dir-row">
        <td>
          <div class="react-directory-filename-column" ${FILE_ICONS_ATTR}="${e.iconName}">
            <svg class="${svgCls}" width="16" height="16" viewBox="0 0 16 16"><path fill="currentColor" d="M2 2h12v12H2z"/></svg>
            <div class="react-directory-filename-cell">
              <a href="#${e.name}"${aria}>${e.name}</a>
            </div>
          </div>
        </td>
        <td class="muted">${e.commit}</td>
        <td class="muted" style="text-align:right;white-space:nowrap;">${e.age}</td>
      </tr>`;
    })
    .join('\n');

  return `<!DOCTYPE html>
<html lang="en" data-color-mode="${isLight ? 'light' : 'dark'}" data-dark-theme="dark" data-light-theme="light" data-ctp-flavor="${flavor}" data-ctp-accent="${accent}">
  <head>
    <meta charset="UTF-8" />
    <title>GitHub + Catppuccin File Explorer Icons (${flavor})</title>
    <style>
      * { box-sizing: border-box; }
      body {
        margin: 0;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", ui-sans-serif, sans-serif;
        background: var(--bgColor-default);
        color: var(--fgColor-default);
        font-size: 13.5px;
      }
      .AppHeader {
        background: var(--header-bgColor);
        color: var(--header-fgColor-default);
        border-bottom: 1px solid var(--borderColor-default);
        padding: 12px 24px;
        display: flex; align-items: center; justify-content: space-between;
      }
      .repo-crumb { font-size: 16px; font-weight: 600; display: flex; align-items: center; gap: 8px; }
      .repo-crumb a { color: var(--fgColor-accent); text-decoration: none; }
      .badge-pill {
        font-size: 11px; font-weight: 600; padding: 2px 9px; border-radius: 999px;
        border: 1px solid var(--borderColor-default); color: var(--fgColor-muted);
      }
      .gh-shell {
        max-width: 1200px; margin: 20px auto; padding: 0 24px;
        display: grid; grid-template-columns: 270px 1fr; gap: 20px; align-items: start;
      }
      .Box {
        background: var(--bgColor-default);
        border: 1px solid var(--borderColor-default);
        border-radius: 8px; overflow: hidden;
      }
      .Box-header {
        background: var(--bgColor-muted);
        border-bottom: 1px solid var(--borderColor-default);
        padding: 10px 16px; display: flex; align-items: center; justify-content: space-between;
        font-weight: 600; font-size: 13px;
      }
      ul[aria-label="Files"] {
        list-style: none; margin: 0; padding: 8px; display: flex; flex-direction: column; gap: 2px;
      }
      .PRIVATE_TreeView-item-content {
        display: flex; align-items: center; gap: 9px; padding: 6px 10px; border-radius: 6px;
        font-size: 13px; color: var(--fgColor-default);
      }
      .PRIVATE_TreeView-item-content[${FILE_ICONS_OPEN_ATTR}="1"] {
        background: var(--bgColor-muted); font-weight: 600;
      }
      .PRIVATE_TreeView-item-visual { display: inline-flex; align-items: center; width: 16px; height: 16px; flex-shrink: 0; }
      .dir-table { width: 100%; border-collapse: collapse; }
      .dir-row td {
        padding: 9px 16px; border-bottom: 1px solid var(--borderColor-muted, var(--borderColor-default));
        font-size: 13px; vertical-align: middle;
      }
      .dir-row:last-child td { border-bottom: none; }
      .react-directory-filename-column { display: flex; align-items: center; gap: 10px; }
      .react-directory-filename-column svg { width: 16px; height: 16px; flex-shrink: 0; }
      .react-directory-filename-cell a {
        color: var(--fgColor-default); text-decoration: none; font-weight: 500;
      }
      .muted { color: var(--fgColor-muted); }
    </style>
    <style id="ctp-ext-style" data-ctp-managed="1">${ghCss}</style>
    <style id="ctp-file-icons-style" data-ctp-managed="1">${iconsCss}</style>
  </head>
  <body>
    <header class="AppHeader">
      <div class="repo-crumb">
        <a href="#org">catppuccin</a> / <a href="#repo"><strong>catppuccin-userstyle</strong></a>
        <span class="badge-pill">656 File Explorer Icons Active</span>
      </div>
      <span class="badge-pill">Mocha · Mauve · 7 Platforms</span>
    </header>
    <main class="gh-shell">
      <aside class="Box">
        <div class="Box-header"><span>Files</span><span class="muted">main</span></div>
        <ul aria-label="Files">
          ${sideTreeItems}
        </ul>
      </aside>
      <section class="Box">
        <div class="Box-header">
          <span>catppuccin-bot · feat: integrate all 656 web-file-explorer-icons</span>
          <span class="muted">10 entries · 0 DOM mutations</span>
        </div>
        <table class="dir-table">
          <tbody>
            ${tableRows}
          </tbody>
        </table>
      </section>
    </main>
  </body>
</html>`;
}

/**
 * Realistic modern Gmail (GM3) fixture supporting BOTH default Light-Mode Gmail DOM
 * and built-in Dark-Mode Gmail DOM, themed live by `dist/chrome/styles/gmail.json`.
 * Covers: top app bar + search bar, left app rail + nav sidebar + Compose CTA,
 * inbox tabs, unread/read/selected rows, split reading pane with embedded photo &
 * explicit white HTML newsletter card, floating Compose modal, and Workspace side panel.
 */
function buildGmailFixtureHtml(
  flavor: FlavorId,
  accent: AccentId,
  nativeMode: 'light' | 'dark',
): string {
  const bundle = loadDistBundle('gmail');
  const css = instantiateStyleBundle(
    bundle,
    flavor,
    accent,
    'https://mail.google.com/mail/u/0/#inbox',
    'mail.google.com',
  );
  const emailPhoto = makePhotoDataUri(['#2563eb', '#f59e0b', '#ec4899']);
  const isNativeDark = nativeMode === 'dark';

  // Authentic unstyled Gmail Light vs Dark baseline CSS (that our Catppuccin gmail.json must cleanly override!)
  const nativeBg = isNativeDark ? '#111111' : '#f6f8fc';
  const nativePane = isNativeDark ? '#1f1f1f' : '#ffffff';
  const nativeRead = isNativeDark ? '#181818' : '#f2f6fc';
  const nativeText = isNativeDark ? '#e8eaed' : '#202124';
  const nativeMuted = isNativeDark ? '#9aa0a6' : '#5f6368';
  const nativeBorder = isNativeDark ? '#3c4043' : '#e0e0e0';
  const nativeSearch = isNativeDark ? '#2c2c2c' : '#eaf1fb';

  return `<!DOCTYPE html>
<html lang="en" data-ctp-flavor="${flavor}" data-ctp-accent="${accent}">
  <head>
    <meta charset="UTF-8" />
    <title>Gmail — Catppuccin GM3 Fix (${flavor}, native ${nativeMode} DOM)</title>
    <style>
      /* Baseline Gmail native ${nativeMode} DOM CSS */
      * { box-sizing: border-box; }
      body.aAU {
        margin: 0;
        font-family: "Google Sans", Roboto, ui-sans-serif, system-ui, sans-serif;
        background-color: ${nativeBg};
        color: ${nativeText};
        font-size: 13.5px;
      }
      .gmail-root { display: grid; grid-template-rows: 58px 1fr; height: 100vh; overflow: hidden; }
      header[role="banner"] {
        display: flex; align-items: center; justify-content: space-between; gap: 16px;
        padding: 0 18px; background: ${nativeBg};
      }
      .banner-left { display: flex; align-items: center; gap: 12px; font-size: 18px; font-weight: 700; }
      .gmail-badge {
        font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 99px;
        background: var(--gm3-sys-color-primary-container, #e8f0fe);
        color: var(--gm3-sys-color-on-primary-container, #174ea6);
      }
      form[role="search"]#aso_search_form_anchor {
        flex: 1; max-width: 560px; height: 40px; border-radius: 999px;
        display: flex; align-items: center; padding: 0 16px;
        background: ${nativeSearch};
      }
      form[role="search"] input[name="q"] {
        width: 100%; border: none; outline: none; background: transparent;
        color: ${nativeText}; font-size: 14px;
      }
      .gmail-body { display: grid; grid-template-columns: 52px 206px 1fr 48px; min-height: 0; }
      .aeO {
        display: flex; flex-direction: column; align-items: center; gap: 14px; padding: 14px 0;
        background: ${nativeBg};
      }
      .rail-dot {
        width: 32px; height: 32px; border-radius: 10px; display: flex; align-items: center;
        justify-content: center; font-size: 12px; font-weight: 700;
        background: var(--gm3-sys-color-surface-container, #e0e0e0);
        color: var(--gm3-sys-color-on-surface, ${nativeText});
      }
      .aeN[role="navigation"] {
        padding: 12px 10px; background: ${nativeBg}; display: flex; flex-direction: column; gap: 8px;
      }
      .z0 > .L3 {
        display: inline-flex; align-items: center; justify-content: center; gap: 8px;
        padding: 11px 20px; border-radius: 14px; font-weight: 700; font-size: 13.5px;
        background: #c2e7ff; color: #001d35; width: fit-content; cursor: pointer;
      }
      .TK { display: flex; flex-direction: column; gap: 2px; }
      .TO {
        display: flex; align-items: center; justify-content: space-between;
        padding: 7px 14px; border-radius: 999px; font-size: 13px;
      }
      .TO.nZ { font-weight: 700; background: #d3e3fd; }
      .bsU { font-size: 12px; font-weight: 700; }
      .bkK > .nH {
        display: grid; grid-template-columns: 1.05fr 1fr; gap: 0;
        background: ${nativePane}; border-radius: 16px 0 0 0; overflow: hidden;
      }
      .inbox-col { display: flex; flex-direction: column; border-right: 1px solid var(--gm3-sys-color-outline-variant, ${nativeBorder}); }
      .G-atb {
        display: flex; align-items: center; justify-content: space-between;
        padding: 8px 14px; border-bottom: 1px solid ${nativeBorder}; font-size: 12px;
      }
      .aKh[role="tablist"] {
        display: grid; grid-template-columns: repeat(3, 1fr);
        border-bottom: 1px solid ${nativeBorder};
      }
      .aAy {
        padding: 10px 12px; font-size: 12.5px; font-weight: 600;
        color: ${nativeMuted}; border-bottom: 3px solid transparent;
      }
      .aAy.J-KU-KO { color: #0b57d0; border-bottom-color: var(--gm3-sys-color-primary, #0b57d0); }
      table.F.cf.zt { width: 100%; border-collapse: collapse; table-layout: fixed; }
      tr.zA td { padding: 10px 10px; font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      tr.zA.zE { background: ${nativePane}; font-weight: 700; }
      tr.zA.yO { background: ${nativeRead}; font-weight: 400; }
      tr.zA.x7 { background: #c2dbff; }
      .brc {
        display: inline-block; margin-left: 6px; padding: 1px 7px; border-radius: 99px;
        font-size: 11px; font-weight: 500;
      }
      .by1 { font-size: 11.5px; font-weight: 600; }
      .boq { font-size: 12px; font-weight: 700; }
      .nH.if { padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; overflow: hidden; background: ${nativePane}; }
      .ha .hP { margin: 0; font-size: 16.5px; font-weight: 700; }
      .gE { display: flex; justify-content: space-between; font-size: 12px; }
      .gD { font-weight: 700; }
      .a3s.aiL { font-size: 12.5px; line-height: 1.5; }
      blockquote.gmail_quote { margin: 6px 0; padding-left: 10px; border-left: 2px solid #ccc; }
      .amn { display: flex; gap: 8px; margin-top: 4px; }
      .amn > .ams { padding: 6px 14px; border-radius: 999px; font-size: 12px; font-weight: 600; display: inline-block; }
      .bAw {
        display: flex; flex-direction: column; align-items: center; gap: 14px; padding: 14px 0;
        background: ${nativeBg}; border-left: 1px solid ${nativeBorder};
      }
      .ws-icon {
        width: 26px; height: 26px; border-radius: 7px; display: flex; align-items: center;
        justify-content: center; font-size: 11px; font-weight: 800; color: #fff;
      }
      /* Floating Compose modal docked bottom-right */
      div[role="dialog"].M9 {
        position: fixed; right: 62px; bottom: 14px; width: 355px; border-radius: 12px;
        overflow: hidden; background: #ffffff; color: #202124; z-index: 20;
      }
      .Hy .m { padding: 9px 14px; font-size: 13px; font-weight: 700; display: flex; justify-content: space-between; }
      .aoD, .aoT { padding: 7px 14px; border-bottom: 1px solid #e0e0e0; font-size: 12px; display: flex; align-items: center; gap: 6px; }
      .vN { padding: 2px 8px; border-radius: 99px; font-size: 11.5px; border: 1px solid #ccc; }
      .Am.Al.editable { padding: 10px 14px; min-height: 58px; font-size: 12.5px; line-height: 1.45; }
      .btC { padding: 8px 14px; display: flex; align-items: center; justify-content: space-between; }
      .aoO.T-I-atl {
        padding: 7px 18px; border-radius: 999px; font-weight: 700; font-size: 12.5px;
        display: inline-block; cursor: pointer;
      }
    </style>
    <style id="ctp-ext-style" data-ctp-managed="1">${css}</style>
  </head>
  <body class="aAU">
    <div class="gmail-root">
      <header role="banner">
        <div class="banner-left">
          <span>Gmail</span>
          <span class="gmail-badge">GM3 Fix · ${flavor.toUpperCase()} · Native ${nativeMode} DOM</span>
        </div>
        <form role="search" id="aso_search_form_anchor">
          <input name="q" type="text" value="label:inbox catppuccin" aria-label="Search mail" readonly />
        </form>
        <div style="font-size:12px;color:var(--gm3-sys-color-on-surface-variant);">workspace@catppuccin.dev</div>
      </header>

      <div class="gmail-body">
        <!-- Far-left Mail/Chat/Meet rail -->
        <aside class="aeO" aria-label="Workspace apps">
          <div class="rail-dot">M</div>
          <div class="rail-dot">C</div>
          <div class="rail-dot">V</div>
        </aside>

        <!-- Navigation sidebar -->
        <nav class="aeN" role="navigation">
          <div class="z0"><div class="L3" id="gmail-compose-btn" role="button" gh="cm">✎ Compose</div></div>
          <div class="TK">
            <div class="TO nZ" id="gmail-nav-inbox"><span class="nU"><a class="n0">Inbox</a></span><span class="bsU">14</span></div>
            <div class="TO"><span class="nU"><a class="n0">Starred</a></span></div>
            <div class="TO"><span class="nU"><a class="n0">Snoozed</a></span></div>
            <div class="TO"><span class="nU"><a class="n0">Sent</a></span></div>
            <div class="TO"><span class="nU"><a class="n0">Drafts</a></span><span class="bsU">2</span></div>
          </div>
        </nav>

        <!-- Main Inbox + Reading Pane -->
        <div class="bkK">
          <div class="nH">
            <section class="inbox-col">
              <div class="G-atb">
                <span>☐ &nbsp; ↻ &nbsp; ⋮ &nbsp; Select · Refresh</span>
                <span style="color:var(--gm3-sys-color-on-surface-variant);">1–50 of 1,284</span>
              </div>
              <div class="aKh" role="tablist">
                <div class="aAy J-KU-KO" role="tab" aria-selected="true"><div class="aKx"><div class="aKz">Primary</div></div></div>
                <div class="aAy" role="tab"><div class="aKx"><div class="aKz">Promotions</div></div></div>
                <div class="aAy" role="tab"><div class="aKx"><div class="aKz">Social</div></div></div>
              </div>
              <table class="F cf zt" role="grid">
                <tbody>
                  <tr class="zA zE" id="gmail-row-unread">
                    <td style="width:28%;"><span class="yW">Catppuccin CI</span></td>
                    <td style="width:56%;"><span class="bog">Release v1.0.0 — 129 sites verified</span> <span class="y2">– All 528 checks passed</span></td>
                    <td style="width:16%;text-align:right;"><span class="xW">9:42 AM</span></td>
                  </tr>
                  <tr class="zA yO" id="gmail-row-read">
                    <td><span class="yW">GitHub</span></td>
                    <td><span class="bog">[catppuccin/userstyles] PR #2341</span> <span class="y2">– YouTube GM3 tokens</span></td>
                    <td style="text-align:right;"><span class="xW">Yesterday</span></td>
                  </tr>
                  <tr class="zA x7" id="gmail-row-selected">
                    <td><span class="yW">Design Review</span></td>
                    <td><span class="bog">Gmail GM3 Fix Sign-Off</span> <span class="brc">spec.pdf</span></td>
                    <td style="text-align:right;"><span class="xW">Dec 15</span></td>
                  </tr>
                  <tr class="zA yO">
                    <td><span class="boq">Draft</span></td>
                    <td><span class="bog">Chrome Web Store &amp; AMO submission</span></td>
                    <td style="text-align:right;"><span class="by1">Snoozed 6 PM</span></td>
                  </tr>
                </tbody>
              </table>
            </section>

            <!-- Email Reading Pane -->
            <section class="nH if" id="gmail-reading-pane">
              <div class="ha"><h2 class="hP">Release v1.0.0 — Catppuccin GM3 Email Preview</h2></div>
              <div class="gE">
                <div><span class="gD">Catppuccin Design Bot</span> <span class="go">&lt;bot@catppuccin.dev&gt;</span></div>
                <span class="g3">9:42 AM</span>
              </div>
              <div class="a3s aiL" id="gmail-email-body">
                <div>Hi team — plain-text paragraphs and <a href="#release">accent links</a> render with crisp Catppuccin contrast in both default light and dark Gmail.</div>
                <blockquote class="gmail_quote">Quoted reply thread stays calmly muted with a surface2 left border.</blockquote>
                <img id="gmail-email-photo" alt="Embedded email illustration" src="${emailPhoto}" style="width:100%;height:96px;object-fit:cover;border-radius:8px;margin:6px 0;display:block;" />
                <table id="gmail-white-newsletter" bgcolor="#ffffff" style="background-color: #ffffff; width: 100%; border-radius: 8px; padding: 8px 10px; border: 1px solid #d0d7de;">
                  <tr><td>Explicit white HTML newsletter card retains readable dark ink (#4c4f69) on Mocha.</td></tr>
                </table>
              </div>
              <div class="amn">
                <span class="ams">↩ Reply</span>
                <span class="ams">↪ Forward</span>
              </div>
            </section>
          </div>
        </div>

        <!-- Right-hand Workspace Side Panel -->
        <aside class="bAw" aria-label="Side panel">
          <div class="ws-icon" style="background:#4285f4;">31</div>
          <div class="ws-icon" style="background:#fbbc04;color:#202124;">K</div>
          <div class="ws-icon" style="background:#34a853;">✓</div>
        </aside>
      </div>

      <!-- Floating Compose Modal -->
      <div role="dialog" class="M9" id="gmail-compose-modal" aria-label="New Message">
        <div class="Hy"><div class="m"><span class="Hp">New Message</span><span class="aYF">– ⤢ ×</span></div></div>
        <div class="aoD"><span class="gQ">To</span><span class="vN"><span class="vT">maintainers@catppuccin.dev</span></span></div>
        <div class="aoT"><span class="gQ">Subject</span><span>Gmail GM3 Light &amp; Dark Theme Fixed</span></div>
        <div class="Am Al editable" contenteditable="true">Compose inputs, recipient chips, and primary Send CTA use high-contrast Catppuccin tokens.</div>
        <div class="btC">
          <span class="aoO T-I-atl" id="gmail-send-btn" role="button">Send</span>
          <span style="font-size:12px;color:var(--gm3-sys-color-on-surface-variant);">A · 📎 · 🖼 · 🗑</span>
        </div>
      </div>
    </div>
  </body>
</html>`;
}

/**
 * Realistic YouTube (PR #2341) watch/browse fixture themed by our compiled `dist/chrome/styles/youtube.json`.
 */
function buildYouTubeFixtureHtml(flavor: FlavorId, accent: AccentId): string {
  const bundle = loadDistBundle('youtube');
  const css = instantiateStyleBundle(
    bundle,
    flavor,
    accent,
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'www.youtube.com',
  );
  const darkAttr = flavor === 'latte' ? '' : ' dark';
  const mainThumb = makePhotoDataUri(['#2563eb', '#f59e0b', '#ec4899']);
  const sideThumb1 = makePhotoDataUri(['#0ea5e9', '#10b981', '#064e3b']);
  const sideThumb2 = makePhotoDataUri(['#7c3aed', '#f43f5e', '#fb923c']);
  const sideThumb3 = makePhotoDataUri(['#14b8a6', '#3b82f6', '#4f46e5']);

  return `<!DOCTYPE html>
<html lang="en"${darkAttr} data-ctp-flavor="${flavor}" data-ctp-accent="${accent}">
  <head>
    <meta charset="UTF-8" />
    <title>YouTube — Catppuccin PR #2341 (${flavor})</title>
    <style>
      /* Baseline YouTube layout referencing native --yt-sys-color-baseline--* & --yt-spec-* tokens */
      * { box-sizing: border-box; }
      body {
        margin: 0;
        font-family: Roboto, ui-sans-serif, system-ui, -apple-system, sans-serif;
        background: var(--yt-sys-color-baseline--base-background, var(--yt-spec-base-background));
        color: var(--yt-sys-color-baseline--text-primary, var(--yt-spec-text-primary));
      }
      ytd-masthead {
        display: flex;
        align-items: center;
        justify-content: space-between;
        height: 56px;
        padding: 0 20px;
        background: var(--yt-sys-color-baseline--menu-background, var(--yt-spec-menu-background));
        border-bottom: 1px solid var(--yt-sys-color-baseline--outline, var(--yt-spec-outline));
      }
      .yt-logo-group { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 18px; }
      .yt-play-badge {
        display: inline-flex; align-items: center; justify-content: center;
        width: 30px; height: 21px; border-radius: 6px;
        background: var(--yt-spec-static-brand-red, var(--yt-sys-color-baseline--red-indicator));
        color: var(--yt-sys-color-baseline--text-primary-inverse);
        font-size: 11px; font-weight: 800;
      }
      .yt-search-bar {
        display: flex; align-items: center; width: 460px; height: 36px; border-radius: 999px;
        background: var(--yt-sys-color-baseline--base-background);
        border: 1px solid var(--yt-sys-color-baseline--outline-opaque);
        padding: 0 14px; color: var(--yt-sys-color-baseline--text-secondary); font-size: 13px;
      }
      .yt-shell { display: grid; grid-template-columns: 190px 1fr 340px; gap: 18px; padding: 16px 20px; }
      ytd-guide-renderer {
        display: flex; flex-direction: column; gap: 4px;
        background: var(--yt-sys-color-baseline--surface-container);
        border: 1px solid var(--yt-sys-color-baseline--outline);
        border-radius: 12px; padding: 10px; height: fit-content;
      }
      .guide-item {
        padding: 8px 12px; border-radius: 8px; font-size: 13px; font-weight: 500;
        color: var(--yt-sys-color-baseline--text-primary);
      }
      .guide-item.is-active {
        background: var(--yt-sys-color-baseline--raised-background);
        color: var(--yt-sys-color-baseline--call-to-action);
        font-weight: 700;
      }
      .chip-bar { display: flex; gap: 8px; margin-bottom: 12px; flex-wrap: wrap; }
      yt-chip-cloud-chip-renderer {
        display: inline-block; padding: 6px 12px; border-radius: 8px; font-size: 12.5px; font-weight: 600;
        background: var(--yt-sys-color-baseline--raised-background);
        color: var(--yt-sys-color-baseline--text-primary);
      }
      yt-chip-cloud-chip-renderer[selected] {
        background: var(--yt-sys-color-baseline--call-to-action);
        color: var(--yt-sys-color-baseline--text-primary-inverse);
      }
      .html5-video-player {
        position: relative; width: 100%; height: 340px; border-radius: 12px; overflow: hidden;
        background: #000;
      }
      .html5-video-player img#yt-video-frame { width: 100%; height: 100%; object-fit: cover; display: block; }
      .ytp-chrome-bottom {
        position: absolute; left: 0; right: 0; bottom: 0; padding: 10px 14px 12px;
        background: linear-gradient(transparent, rgba(0, 0, 0, 0.72));
      }
      .ytp-progress-bar {
        position: relative; height: 4px; border-radius: 99px;
        background: rgba(255, 255, 255, 0.25); margin-bottom: 8px;
      }
      .ytp-play-progress {
        width: 64%; height: 100%; border-radius: 99px;
        background: var(--yt-sys-color-baseline--red-indicator);
      }
      .ytp-scrubber-button {
        position: absolute; left: 64%; top: -4px; width: 12px; height: 12px; border-radius: 50%;
        background: var(--yt-sys-color-baseline--call-to-action);
      }
      .ytp-controls-row {
        display: flex; justify-content: space-between; font-size: 12px; color: #f8fafc; font-weight: 500;
      }
      .watch-title { margin: 12px 0 8px; font-size: 19px; font-weight: 700; }
      .channel-bar {
        display: flex; align-items: center; justify-content: space-between;
        padding: 10px 14px; border-radius: 12px;
        background: var(--yt-sys-color-baseline--surface-container);
        border: 1px solid var(--yt-sys-color-baseline--outline);
      }
      .sub-btn {
        padding: 8px 16px; border-radius: 999px; border: none; font-weight: 700; font-size: 13px;
        background: var(--yt-sys-color-baseline--call-to-action);
        color: var(--yt-sys-color-baseline--text-primary-inverse);
      }
      .desc-card {
        margin-top: 12px; padding: 12px 14px; border-radius: 12px; font-size: 13px; line-height: 1.45;
        background: var(--yt-sys-color-baseline--raised-background);
        color: var(--yt-sys-color-baseline--text-primary);
      }
      .desc-meta { color: var(--yt-sys-color-baseline--text-secondary); font-size: 12px; margin-bottom: 4px; }
      .up-next { display: flex; flex-direction: column; gap: 10px; }
      .up-next-card {
        display: grid; grid-template-columns: 140px 1fr; gap: 10px; padding: 8px; border-radius: 10px;
        background: var(--yt-sys-color-baseline--surface-container);
        border: 1px solid var(--yt-sys-color-baseline--outline);
      }
      .up-next-card img { width: 140px; height: 78px; border-radius: 8px; object-fit: cover; display: block; }
      .up-next-title { font-size: 13px; font-weight: 600; margin: 0 0 4px; }
      .up-next-sub { font-size: 11.5px; color: var(--yt-sys-color-baseline--text-secondary); margin: 0; }
    </style>
    <style id="ctp-ext-style" data-ctp-managed="1">${css}</style>
  </head>
  <body>
    <ytd-app>
      <ytd-masthead>
        <div class="yt-logo-group">
          <span class="yt-play-badge">▶</span>
          <span>YouTube</span>
          <span style="font-size:11px;padding:2px 8px;border-radius:99px;background:var(--yt-sys-color-baseline--raised-background);color:var(--yt-sys-color-baseline--call-to-action);">PR #2341 · ${flavor.toUpperCase()}</span>
        </div>
        <div class="yt-search-bar">Search Catppuccin setups, themes, Neovim…</div>
        <div style="display:flex;gap:10px;align-items:center;font-size:12.5px;color:var(--yt-sys-color-baseline--text-secondary);">
          <span>+ Create</span>
          <span>Notifications</span>
        </div>
      </ytd-masthead>

      <div class="yt-shell">
        <ytd-guide-renderer>
          <div class="guide-item is-active">Home</div>
          <div class="guide-item">Subscriptions</div>
          <div class="guide-item">Watch Later</div>
          <div class="guide-item">Liked Videos</div>
          <div class="guide-item">Catppuccin Themes</div>
          <div class="guide-item">Linux &amp; Rice</div>
        </ytd-guide-renderer>

        <main>
          <div class="chip-bar">
            <yt-chip-cloud-chip-renderer selected>All</yt-chip-cloud-chip-renderer>
            <yt-chip-cloud-chip-renderer>Catppuccin</yt-chip-cloud-chip-renderer>
            <yt-chip-cloud-chip-renderer>CSS Architecture</yt-chip-cloud-chip-renderer>
            <yt-chip-cloud-chip-renderer>WebExtensions MV3</yt-chip-cloud-chip-renderer>
          </div>

          <div class="html5-video-player">
            <img id="yt-video-frame" alt="Sunset mountain video frame" src="${mainThumb}" />
            <div class="ytp-chrome-bottom">
              <div class="ytp-progress-bar">
                <div class="ytp-play-progress"></div>
                <div class="ytp-scrubber-button"></div>
              </div>
              <div class="ytp-controls-row">
                <span>❚❚ &nbsp; 10:24 / 16:08 &nbsp; • &nbsp; Catppuccin Userstyles PR #2341</span>
                <span>HD · CC · ⛶</span>
              </div>
            </div>
          </div>

          <h1 class="watch-title">Building Byte-Exact Catppuccin Themes for Modern YouTube (PR #2341)</h1>

          <div class="channel-bar">
            <div>
              <div style="font-weight:700;font-size:14px;">Catppuccin Design Systems</div>
              <div style="font-size:12px;color:var(--yt-sys-color-baseline--text-secondary);">128K subscribers</div>
            </div>
            <button type="button" class="sub-btn">Subscribe</button>
          </div>

          <div class="desc-card">
            <div class="desc-meta">42,810 views • Premiered Dec 2026 • #catppuccin #youtube</div>
            Rendered directly with compiled upstream PR #2341 tokens (<code>--yt-sys-color-baseline--*</code> &amp; <code>--yt-spec-*</code>) — zero hashed <code>--t*</code> variables and 100% preserved video thumbnails.
          </div>
        </main>

        <aside class="up-next">
          <div class="up-next-card">
            <img alt="Related thumbnail 1" src="${sideThumb1}" />
            <div>
              <p class="up-next-title">Tokenized Slot-Table LESS Compilation Deep Dive</p>
              <p class="up-next-sub">Catppuccin Core · 18K views</p>
            </div>
          </div>
          <div class="up-next-card">
            <img alt="Related thumbnail 2" src="${sideThumb2}" />
            <div>
              <p class="up-next-title">Zero-FOUC MV3 document_start Architecture</p>
              <p class="up-next-sub">Web Perf Lab · 29K views</p>
            </div>
          </div>
          <div class="up-next-card">
            <img alt="Related thumbnail 3" src="${sideThumb3}" />
            <div>
              <p class="up-next-title">Latte vs Mocha: High-Contrast Pastel Design</p>
              <p class="up-next-sub">Pastel UI · 14K views</p>
            </div>
          </div>
        </aside>
      </div>
    </ytd-app>
  </body>
</html>`;
}

/**
 * Realistic GitHub (upstream) repository + code syntax + diff fixture themed by `dist/chrome/styles/github.json`.
 */
function buildGitHubFixtureHtml(flavor: FlavorId, accent: AccentId): string {
  const bundle = loadDistBundle('github');
  const css = instantiateStyleBundle(
    bundle,
    flavor,
    accent,
    'https://github.com/catppuccin/userstyles',
    'github.com',
  );
  const modeAttrs =
    flavor === 'latte'
      ? 'data-color-mode="light" data-light-theme="light"'
      : 'data-color-mode="dark" data-dark-theme="dark"';

  return `<!DOCTYPE html>
<html lang="en" ${modeAttrs} data-ctp-flavor="${flavor}" data-ctp-accent="${accent}">
  <head>
    <meta charset="UTF-8" />
    <title>catppuccin/userstyles — GitHub Upstream (${flavor})</title>
    <style>
      * { box-sizing: border-box; }
      body {
        margin: 0;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", ui-sans-serif, sans-serif;
        background: var(--bgColor-default);
        color: var(--fgColor-default);
        font-size: 14px;
      }
      .AppHeader {
        background: var(--header-bgColor);
        color: var(--header-fgColor-default);
        border-bottom: 1px solid var(--borderColor-default);
        padding: 12px 24px;
        display: flex; align-items: center; justify-content: space-between;
      }
      .repo-crumb { font-size: 16px; font-weight: 600; }
      .repo-crumb a { color: var(--fgColor-accent); text-decoration: none; }
      .UnderlineNav {
        background: var(--page-header-bgColor, var(--bgColor-muted));
        border-bottom: 1px solid var(--borderColor-default);
        padding: 0 24px; display: flex; gap: 20px;
      }
      .UnderlineNav-item {
        padding: 10px 4px; color: var(--fgColor-muted); font-weight: 500; font-size: 13px;
        border-bottom: 2px solid transparent;
      }
      .UnderlineNav-item.selected {
        color: var(--fgColor-default); font-weight: 600;
        border-bottom-color: var(--underlineNav-borderColor-active, var(--fgColor-accent));
      }
      .gh-container { max-width: 1180px; margin: 20px auto; padding: 0 24px; display: grid; grid-template-columns: 2fr 1fr; gap: 20px; }
      .Box {
        background: var(--bgColor-default);
        border: 1px solid var(--borderColor-default);
        border-radius: 8px; overflow: hidden; margin-bottom: 16px;
      }
      .Box-header {
        background: var(--bgColor-muted);
        border-bottom: 1px solid var(--borderColor-default);
        padding: 10px 16px; display: flex; align-items: center; justify-content: space-between;
        font-weight: 600; font-size: 13px;
      }
      .Box-row {
        padding: 8px 16px; border-bottom: 1px solid var(--borderColor-muted, var(--borderColor-default));
        display: flex; justify-content: space-between; font-size: 13px;
      }
      .Box-row:last-child { border-bottom: none; }
      .muted { color: var(--fgColor-muted); }
      .btn-primary {
        background: var(--button-primary-bgColor-rest);
        color: var(--button-primary-fgColor-rest);
        border: 1px solid var(--button-primary-borderColor-rest);
        border-radius: 6px; padding: 6px 14px; font-weight: 600; font-size: 13px;
      }
      .highlight pre {
        margin: 0; padding: 14px 16px; background: var(--bgColor-muted);
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; line-height: 1.55;
      }
      .pl-c { color: var(--color-prettylights-syntax-comment); }
      .pl-k { color: var(--color-prettylights-syntax-keyword); }
      .pl-en { color: var(--color-prettylights-syntax-entity); }
      .pl-s { color: var(--color-prettylights-syntax-string); }
      .pl-c1 { color: var(--color-prettylights-syntax-constant); }
      .diff-table { width: 100%; border-collapse: collapse; font-family: ui-monospace, Menlo, monospace; font-size: 12px; }
      .diff-table td { padding: 4px 12px; }
      .diff-num { width: 40px; text-align: right; color: var(--fgColor-muted); user-select: none; }
      .blob-num-addition { background: var(--diffBlob-additionNum-bgColor); color: var(--diffBlob-additionNum-fgColor); }
      .blob-code-addition { background: var(--diffBlob-additionLine-bgColor); }
      .blob-num-deletion { background: var(--diffBlob-deletionNum-bgColor); color: var(--diffBlob-deletionNum-fgColor); }
      .blob-code-deletion { background: var(--diffBlob-deletionLine-bgColor); }
      .blob-hunk { background: var(--diffBlob-hunkLine-bgColor); color: var(--fgColor-muted); }
      .contrib-grid { display: flex; gap: 4px; margin-top: 10px; }
      .contrib-cell { width: 16px; height: 16px; border-radius: 3px; }
    </style>
    <style id="ctp-ext-style" data-ctp-managed="1">${css}</style>
  </head>
  <body>
    <header class="AppHeader">
      <div class="repo-crumb">
        <a href="#org">catppuccin</a> / <a href="#repo"><strong>userstyles</strong></a>
        <span style="margin-left:8px;font-size:11px;padding:2px 8px;border-radius:99px;border:1px solid var(--borderColor-default);color:var(--fgColor-muted);">Public · Upstream Exact</span>
      </div>
      <button type="button" class="btn-primary">Code ▾</button>
    </header>
    <nav class="UnderlineNav">
      <div class="UnderlineNav-item selected">Code</div>
      <div class="UnderlineNav-item">Issues (42)</div>
      <div class="UnderlineNav-item">Pull requests (18)</div>
      <div class="UnderlineNav-item">Actions</div>
    </nav>

    <main class="gh-container">
      <div>
        <section class="Box">
          <div class="Box-header">
            <span>catppuccin-bot · chore(styles): verify 127 working upstream styles</span>
            <span class="muted">2 minutes ago</span>
          </div>
          <div class="Box-row"><span>📁 lib/std/v1.less</span><span class="muted">Official Catppuccin LESS stdlib</span></div>
          <div class="Box-row"><span>📁 styles/youtube/catppuccin.user.less</span><span class="muted">fix(youtube): PR #2341 new interface</span></div>
          <div class="Box-row"><span>📄 scripts/compile-userstyles.ts</span><span class="muted">100.000% byte-exact slot-table compiler</span></div>
        </section>

        <section class="Box">
          <div class="Box-header"><span>Syntax Highlighting (Prettylights)</span><span class="muted">TypeScript</span></div>
          <div class="highlight">
            <pre><span class="pl-c">// Compiled 100.000% byte-for-byte from upstream catppuccin/userstyles</span>
<span class="pl-k">export function</span> <span class="pl-en">instantiateStyleBundle</span>(bundle, flavor, accent) {
  <span class="pl-k">const</span> url = <span class="pl-s">"https://github.com/catppuccin/userstyles"</span>;
  <span class="pl-k">return</span> { flavor, accent, exactMatch: <span class="pl-c1">true</span>, sites: <span class="pl-c1">129</span> };
}</pre>
          </div>
        </section>

        <section class="Box">
          <div class="Box-header"><span>Pull Request Diff Preview</span><span class="muted">+2 −1</span></div>
          <table class="diff-table">
            <tr class="blob-hunk"><td class="diff-num">@@</td><td>@@ -14,3 +14,4 @@ styles/youtube/catppuccin.user.less</td></tr>
            <tr><td class="diff-num blob-num-deletion">14</td><td class="blob-code-deletion">- --t38f1a: @base; /* old hashed var */</td></tr>
            <tr><td class="diff-num blob-num-addition">14</td><td class="blob-code-addition">+ --yt-sys-color-baseline--base-background: @base;</td></tr>
            <tr><td class="diff-num blob-num-addition">15</td><td class="blob-code-addition">+ --yt-sys-color-baseline--call-to-action: @accent;</td></tr>
          </table>
        </section>
      </div>

      <aside>
        <section class="Box">
          <div class="Box-header"><span>About</span></div>
          <div style="padding:14px 16px;line-height:1.5;">
            <p style="margin:0 0 10px;">Soothing pastel themes for the web — 127 working upstream userstyles + Discord &amp; GitLab custom adapters.</p>
            <div class="muted" style="font-size:12px;">Accent Contribution Scale:</div>
            <div class="contrib-grid">
              <div class="contrib-cell" style="background:var(--contribution-default-bgColor-0);"></div>
              <div class="contrib-cell" style="background:var(--contribution-default-bgColor-1);"></div>
              <div class="contrib-cell" style="background:var(--contribution-default-bgColor-2);"></div>
              <div class="contrib-cell" style="background:var(--contribution-default-bgColor-3);"></div>
              <div class="contrib-cell" style="background:var(--contribution-default-bgColor-4);"></div>
            </div>
          </div>
        </section>
      </aside>
    </main>
  </body>
</html>`;
}

/**
 * Upgraded Adaptive Engine v2 sample light-mode web page featuring:
 * - Light-pastel callouts (#e8f0fe info, #fef7e0 warning, #fce8e6 error, #e6f4ea success)
 * - Nested card <header> and <footer> landmarks (must NOT get flat mantle boxes!)
 * - Saturated brand CTA (#2563eb) + syntax code block + photo/canvas/SVG media
 */
function buildAdaptiveSampleHtml(flavor: 'latte' | 'mocha', accent: string): string {
  const settings = {
    globalEnabled: true,
    flavor,
    autoSystemTheme: false,
    lightFlavor: 'latte',
    darkFlavor: 'mocha',
    accent,
    oledCrust: false,
    customScrollbars: true,
    customSelection: true,
    adaptiveFallback: true,
    adaptiveContrastBoost: true,
    preserveMedia: true,
    disabledAdapters: [],
    siteRules: {},
    version: 1,
  };
  const photoUri = makePhotoDataUri(['#3b82f6', '#f59e0b', '#ec4899']);

  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Adaptive Engine v2 Verification (${flavor})</title>
    <script>
      (function () {
        var stored = { catppuccin_settings: ${JSON.stringify(settings)} };
        var messageListeners = [];
        window.__ctpGetDiagnostics = function () {
          return new Promise(function (resolve) {
            for (var i = 0; i < messageListeners.length; i++) {
              var handled = false;
              var res = messageListeners[i]({ type: 'GET_TAB_DIAGNOSTICS' }, {}, function (reply) {
                handled = true;
                resolve(reply);
              });
              if (res && typeof res.then === 'function') { res.then(resolve); return; }
              if (handled) return;
            }
            resolve(null);
          });
        };
        window.chrome = {
          runtime: {
            id: 'visual-verify-extension',
            sendMessage: function (_msg, cb) {
              if (cb) cb({ ok: true });
              return Promise.resolve({ ok: true });
            },
            onMessage: {
              addListener: function (fn) { messageListeners.push(fn); },
              removeListener: function (fn) {
                var idx = messageListeners.indexOf(fn);
                if (idx >= 0) messageListeners.splice(idx, 1);
              }
            }
          },
          storage: {
            local: {
              get: function (keys, cb) {
                var out = {};
                if (typeof keys === 'string') {
                  if (keys in stored) out[keys] = stored[keys];
                } else {
                  Object.assign(out, stored);
                }
                if (cb) { cb(out); return; }
                return Promise.resolve(out);
              },
              set: function (items, cb) {
                Object.assign(stored, items);
                if (cb) { cb(); return; }
                return Promise.resolve();
              },
              remove: function (_keys, cb) { if (cb) cb(); return Promise.resolve(); }
            },
            onChanged: { addListener: function () {}, removeListener: function () {} }
          }
        };
      })();
    </script>
    <script src="/adaptive.js"></script>
    <script src="/content.js"></script>
    <style>
      * { box-sizing: border-box; }
      body {
        margin: 0;
        font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
        background-color: #ffffff;
        color: #1f2328;
        line-height: 1.5;
      }
      header.site-nav {
        display: flex; align-items: center; justify-content: space-between;
        padding: 12px 26px; background-color: #f6f8fa; border-bottom: 1px solid #d0d7de;
      }
      .nav-brand { font-size: 15px; font-weight: 700; color: #1f2328; }
      .nav-links { display: flex; gap: 16px; align-items: center; }
      .nav-links a { color: #0969da; text-decoration: none; font-weight: 500; font-size: 13.5px; }
      .layout {
        max-width: 1180px; margin: 18px auto; padding: 0 22px;
        display: grid; grid-template-columns: 1.75fr 1fr; gap: 18px;
      }
      .card {
        background-color: #ffffff; color: #1f2328;
        border: 1px solid #d0d7de; border-radius: 12px; padding: 18px;
      }
      /* Nested card header & footer with transparent backgrounds — must NOT get flat mantle boxes! */
      .card header.card-header {
        display: flex; justify-content: space-between; align-items: center;
        margin-bottom: 10px; padding-bottom: 8px; border-bottom: 1px solid #e5e7eb;
      }
      .card footer.card-footer {
        margin-top: 12px; padding-top: 8px; border-top: 1px solid #e5e7eb;
        font-size: 12px; color: #59636e;
      }
      .card h1 { margin: 0; font-size: 19px; color: #1f2328; }
      .card h2 { margin: 0 0 8px; font-size: 15px; color: #1f2328; }
      .muted { color: #59636e; font-size: 12.5px; margin: 0 0 12px; }
      .callout-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin: 12px 0; }
      .callout { padding: 10px 12px; border-radius: 8px; font-size: 12.5px; font-weight: 500; }
      .callout-info { background-color: #e8f0fe; color: #174ea6; border: 1px solid #c6dafc; }
      .callout-warn { background-color: #fef7e0; color: #7c4a03; border: 1px solid #fde293; }
      .callout-err { background-color: #fce8e6; color: #a50e0e; border: 1px solid #fad2cf; }
      .callout-ok { background-color: #e6f4ea; color: #137333; border: 1px solid #ceead6; }
      .btn-row { display: flex; gap: 10px; margin: 12px 0; align-items: center; }
      .btn-brand {
        background-color: #2563eb; color: #ffffff; border: none;
        border-radius: 8px; padding: 7px 14px; font-weight: 600; font-size: 13px;
      }
      .btn-neutral {
        background-color: #f3f4f6; color: #24292f; border: 1px solid #d0d7de;
        border-radius: 8px; padding: 7px 14px; font-weight: 500; font-size: 13px;
      }
      .badge-ok { background-color: #16a34a; color: #ffffff; border-radius: 999px; padding: 3px 10px; font-size: 12px; font-weight: 600; }
      pre {
        background-color: #f6f8fa; border: 1px solid #d8dee4; border-radius: 8px;
        padding: 10px 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; margin: 10px 0;
      }
      .sidebar-stack { display: flex; flex-direction: column; gap: 14px; }
      .media-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 8px; }
      .media-box { border: 1px solid #d0d7de; border-radius: 8px; padding: 6px; background: #f6f8fa; }
      .media-box img, .media-box canvas, .media-box svg { display: block; width: 100%; height: 104px; border-radius: 6px; }
      .form-row { display: flex; gap: 8px; margin-top: 8px; }
      .form-row input {
        flex: 1; padding: 7px 10px; border-radius: 6px;
        border: 1px solid #d0d7de; background: #f6f8fa; color: #1f2328;
      }
    </style>
  </head>
  <body>
    <header class="site-nav" id="top-chrome">
      <div class="nav-brand">Acme Engineering Docs</div>
      <nav class="nav-links">
        <a href="#overview">Overview</a>
        <a href="#callouts">Pastel Tints</a>
        <a href="#media">Media Safety</a>
        <span class="badge-ok">Healthy</span>
      </nav>
    </header>

    <main class="layout">
      <article class="card" id="article-card">
        <header class="card-header" id="nested-card-header">
          <h1>Adaptive Engine v2 — Monotonic Depth &amp; Pastel Rescue</h1>
          <span class="muted" style="margin:0;">${flavor.toUpperCase()}</span>
        </header>

        <p style="margin:0 0 10px;font-size:13.5px;">
          Light-pastel alert banners below must convert into subtle Catppuccin tinted glass in dark flavors (zero blinding white blowout),
          while nested <code>&lt;header&gt;</code>/<code>&lt;footer&gt;</code> landmarks stay clean and transparent.
        </p>

        <div class="callout-grid">
          <div class="callout callout-info" id="callout-info">Info (#e8f0fe): 129 curated sites ready via lazy JSON bundles.</div>
          <div class="callout callout-warn" id="callout-warn">Warning (#fef7e0): 7 upstream sites carry minor upstream caveats.</div>
          <div class="callout callout-err" id="callout-err">Error (#fce8e6): Excluded 2 broken upstream styles safely.</div>
          <div class="callout callout-ok" id="callout-ok">Success (#e6f4ea): 100.000% byte-exact LESS match verified.</div>
        </div>

        <div class="btn-row">
          <button type="button" class="btn-brand" id="brand-cta">Deploy Theme</button>
          <button type="button" class="btn-neutral" id="neutral-btn">Inspect Tokens</button>
          <a href="#docs">Read API specification →</a>
        </div>

        <pre><code><span style="color:#8839ef">export function</span> <span style="color:#1e66f5">harmonizePastel</span>(rgb) {
  <span style="color:#40a02b">// Converts lum >= 0.72 light-pastel banners to Catppuccin glass</span>
  <span style="color:#8839ef">return</span> { tint: <span style="color:#fe640b">'blue'</span>, preserveBrandCta: <span style="color:#fe640b">true</span> };
}</code></pre>

        <footer class="card-footer" id="nested-card-footer">
          Nested article footer — verified transparent without flat landmark box-slapping.
        </footer>
      </article>

      <aside class="sidebar-stack">
        <section class="card" id="media-card">
          <h2>Media &amp; Graphics Preservation</h2>
          <p class="muted">Photo, SVG chart, and HTML5 canvas retain original colors.</p>
          <div class="media-grid">
            <div class="media-box">
              <img id="sample-photo" alt="Sunset mountain illustration" src="${photoUri}" />
            </div>
            <div class="media-box">
              <canvas id="sample-canvas" width="240" height="104"></canvas>
            </div>
          </div>
          <div class="media-box" style="margin-top:10px;">
            <svg id="sample-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 280 90">
              <rect x="8" y="45" width="38" height="35" rx="4" fill="#ef4444"/>
              <rect x="58" y="25" width="38" height="55" rx="4" fill="#f59e0b"/>
              <rect x="108" y="15" width="38" height="65" rx="4" fill="#22c55e"/>
              <rect x="158" y="32" width="38" height="48" rx="4" fill="#3b82f6"/>
              <rect x="208" y="10" width="38" height="70" rx="4" fill="#a855f7"/>
            </svg>
          </div>
        </section>

        <section class="card" id="controls-card">
          <h2>Elevated Form Controls</h2>
          <p class="muted">Monotonic surface contrast on #f6f8fa controls.</p>
          <div class="form-row">
            <input type="text" value="catppuccin.dev" aria-label="Domain filter" />
            <button type="button" class="btn-neutral">Filter</button>
          </div>
        </section>
      </aside>
    </main>

    <script>
      (function () {
        var c = document.getElementById('sample-canvas');
        var ctx = c && c.getContext('2d');
        if (!ctx) return;
        var g = ctx.createLinearGradient(0, 0, 240, 104);
        g.addColorStop(0, '#0ea5e9');
        g.addColorStop(0.5, '#8b5cf6');
        g.addColorStop(1, '#f43f5e');
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, 240, 104);
        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 14px system-ui, sans-serif';
        ctx.fillText('HTML5 Canvas', 68, 56);
      })();
    </script>
  </body>
</html>`;
}

function buildLinkNavFixtureHtml(
  page: 'a' | 'b',
  flavor: 'mocha' | 'latte',
  accent: string,
  sessionSeed: Record<string, unknown>,
): string {
  const settings = {
    globalEnabled: true,
    flavor,
    autoSystemTheme: false,
    lightFlavor: 'latte',
    darkFlavor: 'mocha',
    accent,
    oledCrust: false,
    customScrollbars: true,
    customSelection: true,
    adaptiveFallback: true,
    adaptiveContrastBoost: true,
    preserveMedia: true,
    disabledAdapters: [],
    siteRules: {},
    version: 1,
  };
  const ghCss = instantiateStyleBundle(
    loadDistBundle('github'),
    flavor,
    accent as AccentId,
    'https://github.com/catppuccin/userstyle',
    'github.com',
  );
  // Minimal inline curated CSS matching our 127.0.0.1 navigation test via customCss rule
  // so `content.js` exercises the real extension-private storage.session warm-cache + prepaint pipeline!
  const testSettings = {
    ...settings,
    siteRules: {
      '127.0.0.1': {
        hostname: '127.0.0.1',
        enabled: true,
        mode: 'adaptive',
        customCss: '/* zero-flash-nav-marker */ .nav-card { border-color: var(--ctp-accent) !important; }',
      },
    },
  };

  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>Zero-Flash Navigation Page ${page.toUpperCase()}</title>
    <link rel="stylesheet" href="/prepaint/${flavor}.css" />
    <script>
      (function () {
        window.__ctpStyleRpcCalls = 0;
        var stored = { catppuccin_settings: ${JSON.stringify(testSettings)} };
        var sessionStore = ${JSON.stringify(sessionSeed)};
        window.__ctpSessionSnapshot = function () { return Object.assign({}, sessionStore); };
        function syncSessionToHarness() {
          try {
            fetch('/__ctp_session_sync', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(sessionStore),
              keepalive: true,
            }).catch(function () {});
          } catch (_e) {}
        }
        window.chrome = {
          runtime: {
            id: 'zero-flash-nav-test',
            sendMessage: function (msg, cb) {
              var reply = { ok: true };
              if (msg && msg.type === 'GET_WARM_CACHE') {
                var key = 'ctp_warm_v2:' + location.origin.toLowerCase() + ':' + (msg.urlBucket || 'default');
                var rec = sessionStore[key] || null;
                reply = { ok: true, entry: rec };
                if (cb) cb(reply);
                return Promise.resolve(reply);
              }
              if (msg && msg.type === 'SET_WARM_CACHE') {
                var wKey = 'ctp_warm_v2:' + location.origin.toLowerCase() + ':' + (msg.urlBucket || 'default');
                sessionStore[wKey] = msg.entry;
                syncSessionToHarness();
                reply = { ok: true, stored: true };
                if (cb) cb(reply);
                return Promise.resolve(reply);
              }
              if (msg && msg.type === 'GET_STYLE_CSS') {
                window.__ctpStyleRpcCalls += 1;
                reply = { ok: true, css: ${JSON.stringify(ghCss.slice(0, 2000))}, renderMs: 0.4, bytes: 2000 };
                setTimeout(function () { if (cb) cb(reply); }, 50);
                return new Promise(function (r) { setTimeout(function () { r(reply); }, 50); });
              }
              if (cb) cb(reply);
              return Promise.resolve(reply);
            },
            onMessage: { addListener: function () {}, removeListener: function () {} }
          },
          storage: {
            local: {
              get: function (_keys, cb) {
                // Delay storage.local IPC by 35ms to simulate real async MV3 storage latency!
                setTimeout(function () { if (cb) cb(stored); }, 35);
                return new Promise(function (r) { setTimeout(function () { r(stored); }, 35); });
              },
              set: function (items, cb) {
                Object.assign(stored, items);
                if (cb) cb();
                return Promise.resolve();
              }
            },
            session: {
              get: function (keys, cb) {
                var out = {};
                if (!keys) {
                  Object.assign(out, sessionStore);
                } else {
                  var list = Array.isArray(keys) ? keys : [keys];
                  for (var i = 0; i < list.length; i++) {
                    var k = list[i];
                    if (Object.prototype.hasOwnProperty.call(sessionStore, k)) {
                      out[k] = sessionStore[k];
                    }
                  }
                }
                if (cb) cb(out);
                return Promise.resolve(out);
              },
              set: function (items, cb) {
                Object.assign(sessionStore, items);
                syncSessionToHarness();
                if (cb) cb();
                return Promise.resolve();
              },
              remove: function (keys, cb) {
                var list = Array.isArray(keys) ? keys : [keys];
                for (var i = 0; i < list.length; i++) {
                  delete sessionStore[list[i]];
                }
                syncSessionToHarness();
                if (cb) cb();
                return Promise.resolve();
              }
            },
            onChanged: { addListener: function () {}, removeListener: function () {} }
          }
        };
      })();
    </script>
    <script src="/adaptive.js"></script>
    <script src="/content.js"></script>
    <script>
      // Captures pre-body paint (prepaint/*.css at 0ms + storage.session warm mount on microtask before 35ms storage.local!)
      window.__ctpSyncBeforeBody = {
        bodyExists: Boolean(document.body),
        stylePresent: Boolean(document.getElementById('ctp-ext-style')),
        styleBytes: (document.getElementById('ctp-ext-style') && document.getElementById('ctp-ext-style').textContent)
          ? document.getElementById('ctp-ext-style').textContent.length
          : 0,
        hasMarker: Boolean(
          document.getElementById('ctp-ext-style') &&
          (document.getElementById('ctp-ext-style').textContent || '').includes('zero-flash-nav-marker')
        ),
        flavorAttr: document.documentElement.getAttribute('data-ctp-flavor'),
        rootBg: getComputedStyle(document.documentElement).backgroundColor,
      };
      Promise.resolve().then(function () {
        Promise.resolve().then(function () {
          var el = document.getElementById('ctp-ext-style');
          window.__ctpWarmPreStorage = {
            stylePresent: Boolean(el),
            styleBytes: el && el.textContent ? el.textContent.length : 0,
            hasMarker: Boolean(el && (el.textContent || '').includes('zero-flash-nav-marker')),
            flavorAttr: document.documentElement.getAttribute('data-ctp-flavor'),
            rootBg: getComputedStyle(document.documentElement).backgroundColor,
          };
        });
      });
    </script>
    <style>
      body { margin: 0; font-family: system-ui, sans-serif; background: #ffffff; color: #111111; padding: 32px; }
      .nav-card { max-width: 720px; margin: 0 auto; background: #ffffff; border: 2px solid #d0d7de; border-radius: 12px; padding: 24px; }
      a.nav-link { display: inline-block; margin-top: 16px; padding: 10px 18px; border-radius: 8px; background: #2563eb; color: #ffffff; text-decoration: none; font-weight: 600; }
    </style>
  </head>
  <body>
    <main class="nav-card">
      <h1>Zero-Flash Multi-Page Navigation — Page ${page.toUpperCase()}</h1>
      <p>Verifies native MV3 prepaint CSS + extension-private storage.session warm-cache (0 host storage bytes).</p>
      <a class="nav-link" id="nav-next-link" href="/nav-page-${page === 'a' ? 'b' : 'a'}.html">
        Navigate to Page ${page === 'a' ? 'B' : 'A'} →
      </a>
    </main>
  </body>
</html>`;
}

function startStaticServer(): Promise<{ server: http.Server; baseUrl: string }> {
  const simulatedExtensionSession: Record<string, unknown> = {};
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = reqUrl.pathname;

      if (pathname === '/__ctp_session_sync' && req.method === 'POST') {
        let body = '';
        req.on('data', (chunk: Buffer) => {
          body += chunk.toString('utf8');
        });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body) as Record<string, unknown>;
            for (const k of Object.keys(simulatedExtensionSession)) {
              delete simulatedExtensionSession[k];
            }
            Object.assign(simulatedExtensionSession, parsed);
          } catch {
            // ignore
          }
          res.writeHead(204);
          res.end();
        });
        return;
      }

      if (pathname === '/fixture-gmail.html') {
        const flavor = (reqUrl.searchParams.get('flavor') ?? 'mocha') as FlavorId;
        const accent = (reqUrl.searchParams.get('accent') ?? (flavor === 'latte' ? 'blue' : 'mauve')) as AccentId;
        const nativeMode = reqUrl.searchParams.get('native') === 'dark' ? 'dark' : 'light';
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(buildGmailFixtureHtml(flavor, accent, nativeMode));
        return;
      }

      if (pathname === '/fixture-youtube.html') {
        const flavor = (reqUrl.searchParams.get('flavor') ?? 'mocha') as FlavorId;
        const accent = (reqUrl.searchParams.get('accent') ?? (flavor === 'latte' ? 'blue' : 'mauve')) as AccentId;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(buildYouTubeFixtureHtml(flavor, accent));
        return;
      }

      if (pathname === '/fixture-github-icons.html') {
        const flavor = (reqUrl.searchParams.get('flavor') ?? 'mocha') as FlavorId;
        const accent = (reqUrl.searchParams.get('accent') ?? (flavor === 'latte' ? 'blue' : 'mauve')) as AccentId;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(buildGitHubFileIconsFixtureHtml(flavor, accent));
        return;
      }

      if (pathname === '/fixture-github.html') {
        const flavor = (reqUrl.searchParams.get('flavor') ?? 'mocha') as FlavorId;
        const accent = (reqUrl.searchParams.get('accent') ?? 'mauve') as AccentId;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(buildGitHubFixtureHtml(flavor, accent));
        return;
      }

      if (pathname === '/nav-page-a.html' || pathname === '/nav-page-b.html') {
        const page = pathname === '/nav-page-a.html' ? 'a' : 'b';
        const flavor = reqUrl.searchParams.get('flavor') === 'latte' ? 'latte' : 'mocha';
        const accent = reqUrl.searchParams.get('accent') || (flavor === 'latte' ? 'blue' : 'mauve');
        if (page === 'a') {
          for (const k of Object.keys(simulatedExtensionSession)) {
            delete simulatedExtensionSession[k];
          }
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(buildLinkNavFixtureHtml(page, flavor, accent, simulatedExtensionSession));
        return;
      }

      if (pathname === '/fixture-adaptive.html') {
        const flavor = reqUrl.searchParams.get('flavor') === 'latte' ? 'latte' : 'mocha';
        const accent = reqUrl.searchParams.get('accent') || (flavor === 'latte' ? 'blue' : 'mauve');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(buildAdaptiveSampleHtml(flavor, accent));
        return;
      }

      const relPath = pathname.replace(/^\/+/, '');
      const absPath = path.resolve(DIST_CHROME, relPath);
      if (!absPath.startsWith(DIST_CHROME) || !fs.existsSync(absPath) || fs.statSync(absPath).isDirectory()) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found');
        return;
      }

      const ext = path.extname(absPath);
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream' });
      fs.createReadStream(absPath).pipe(res);
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind local verification HTTP server'));
        return;
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function launchChromium(binaryPath: string): Promise<{
  proc: ChildProcess;
  debugPort: number;
  userDataDir: string;
}> {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctp-visual-'));
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    `--window-size=${VIEWPORT_WIDTH},${VIEWPORT_HEIGHT}`,
    'about:blank',
  ];
  if (path.basename(binaryPath) === 'chrome-headless-shell') {
    args.shift();
  }

  const proc = spawn(binaryPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const debugPort = await new Promise<number>((resolve, reject) => {
    let stderrBuf = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for Chromium DevTools port. stderr:\n${stderrBuf}`));
    }, 15_000);

    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
      const match = stderrBuf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (match && match[1]) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });

    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chromium exited early with code ${String(code)}. stderr:\n${stderrBuf}`));
    });
  });

  return { proc, debugPort, userDataDir };
}

type CaptureKind =
  | 'gmail'
  | 'youtube'
  | 'github'
  | 'github-icons'
  | 'adaptive'
  | 'popup'
  | 'options'
  | 'options-icons';

interface CaptureSpec {
  readonly name: string;
  readonly kind: CaptureKind;
  readonly urlPath: string;
  readonly outputFile: string;
  readonly expectedFlavor: 'latte' | 'mocha';
  readonly expectedTextSnippet?: string;
}

async function runCapture(
  debugPort: number,
  baseUrl: string,
  outDir: string,
  spec: CaptureSpec,
): Promise<string> {
  const targetRes = await fetch(
    `http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent('about:blank')}`,
    { method: 'PUT' },
  );
  const target = (await targetRes.json()) as { id: string; webSocketDebuggerUrl: string };
  const cdp = await CdpClient.connect(target.webSocketDebuggerUrl);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  try {
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: VIEWPORT_WIDTH,
      height: VIEWPORT_HEIGHT,
      deviceScaleFactor: 2,
      mobile: false,
    });

    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error') {
        const args = (params.args as Array<{ value?: unknown; description?: string }>) ?? [];
        consoleErrors.push(args.map((a) => String(a.value ?? a.description ?? '')).join(' '));
      }
    });
    cdp.on('Runtime.exceptionThrown', (params) => {
      const details = params.exceptionDetails as { text?: string; exception?: { description?: string } };
      pageErrors.push(details.exception?.description ?? details.text ?? 'Uncaught page exception');
    });

    const loadDone = new Promise<void>((resolve) => {
      cdp.on('Page.loadEventFired', () => resolve());
    });

    await cdp.send('Page.navigate', { url: `${baseUrl}${spec.urlPath}` });
    await Promise.race([loadDone, wait(5000)]);
    await wait(500);

    const summary = await cdp.evaluate<{
      flavorAttr: string | null;
      bodyBg: string;
      text: string;
      extra: Record<string, unknown>;
    }>(`(async () => {
      const flavorAttr = document.documentElement.getAttribute('data-ctp-flavor');
      const bodyBg = getComputedStyle(document.body).backgroundColor;
      const text = (document.body.innerText || '').trim();
      const extra = {};

      if (${JSON.stringify(spec.kind)} === 'gmail') {
        const rootCs = getComputedStyle(document.documentElement);
        const unread = document.getElementById('gmail-row-unread');
        const read = document.getElementById('gmail-row-read');
        const selected = document.getElementById('gmail-row-selected');
        const sendBtn = document.getElementById('gmail-send-btn');
        const emailPhoto = document.getElementById('gmail-email-photo');
        const whiteCard = document.getElementById('gmail-white-newsletter');
        extra.gm3Bg = rootCs.getPropertyValue('--gm3-sys-color-background').trim();
        extra.gm3Primary = rootCs.getPropertyValue('--gm3-sys-color-primary').trim();
        extra.unreadBg = unread ? getComputedStyle(unread).backgroundColor : '';
        extra.unreadShadow = unread ? getComputedStyle(unread).boxShadow : '';
        extra.readBg = read ? getComputedStyle(read).backgroundColor : '';
        extra.selectedBg = selected ? getComputedStyle(selected).backgroundColor : '';
        extra.selectedShadow = selected ? getComputedStyle(selected).boxShadow : '';
        extra.sendBtnBg = sendBtn ? getComputedStyle(sendBtn).backgroundColor : '';
        extra.sendBtnColor = sendBtn ? getComputedStyle(sendBtn).color : '';
        extra.photoFilter = emailPhoto ? getComputedStyle(emailPhoto).filter : 'missing';
        extra.newsletterColor = whiteCard ? getComputedStyle(whiteCard).color : '';
      } else if (${JSON.stringify(spec.kind)} === 'youtube') {
        const rootCs = getComputedStyle(document.documentElement);
        const frame = document.getElementById('yt-video-frame');
        extra.ytBaseBg = rootCs.getPropertyValue('--yt-sys-color-baseline--base-background').trim();
        extra.ytCta = rootCs.getPropertyValue('--yt-sys-color-baseline--call-to-action').trim();
        extra.videoFilter = frame ? getComputedStyle(frame).filter : 'missing';
      } else if (${JSON.stringify(spec.kind)} === 'github') {
        const rootCs = getComputedStyle(document.documentElement);
        extra.ghBg = rootCs.getPropertyValue('--bgColor-default').trim();
        extra.ghHeader = rootCs.getPropertyValue('--header-bgColor').trim();
        extra.ghKeyword = rootCs.getPropertyValue('--color-prettylights-syntax-keyword').trim();
      } else if (${JSON.stringify(spec.kind)} === 'github-icons') {
        const rows = Array.from(document.querySelectorAll('[data-catppuccin-file-explorer-icons]'));
        const svgs = Array.from(document.querySelectorAll('.react-directory-filename-column svg'));
        const bgImages = svgs.map((svg) => getComputedStyle(svg).backgroundImage);
        const iconStyle = document.getElementById('ctp-file-icons-style')?.textContent ?? '';
        extra.taggedRows = rows.length;
        extra.svgDataUriCount = bgImages.filter((bg) => bg.includes('data:image/svg+xml')).length;
        extra.hasRawVscodeVar = iconStyle.includes('var(--vscode-ctp-');
      } else if (${JSON.stringify(spec.kind)} === 'options-icons') {
        const imgs = Array.from(document.querySelectorAll('#icons-preview-grid img.icon-preview-img'));
        const providers = Array.from(document.querySelectorAll('#icons-providers-grid input[type="checkbox"]'));
        extra.enableBtnPresent = document.getElementById('enable-all-icons-btn') !== null;
        extra.previewImgCount = imgs.length;
        extra.previewLoadedCount = imgs.filter((img) => img.complete && img.naturalWidth > 0).length;
        extra.providerSwitches = providers.length;
        extra.providerChecked = providers.filter((p) => p.checked).length;
      } else if (${JSON.stringify(spec.kind)} === 'adaptive') {
        const diagReply = typeof window.__ctpGetDiagnostics === 'function'
          ? await window.__ctpGetDiagnostics()
          : null;
        const diag = diagReply && diagReply.diagnostics ? diagReply.diagnostics : null;
        extra.injectionMs = diag ? diag.injectionMs : -1;
        extra.adaptiveNodes = diag ? diag.adaptiveNodesStyled : 0;
        extra.tints = {
          info: document.getElementById('callout-info')?.getAttribute('data-ctp-tint') ?? null,
          warn: document.getElementById('callout-warn')?.getAttribute('data-ctp-tint') ?? null,
          err: document.getElementById('callout-err')?.getAttribute('data-ctp-tint') ?? null,
          ok: document.getElementById('callout-ok')?.getAttribute('data-ctp-tint') ?? null,
        };
        extra.nestedHeaderBg = getComputedStyle(document.getElementById('nested-card-header')).backgroundColor;
        extra.nestedFooterBg = getComputedStyle(document.getElementById('nested-card-footer')).backgroundColor;
        extra.brandBtnBg = getComputedStyle(document.getElementById('brand-cta')).backgroundColor;
        const mediaIds = ['sample-photo', 'sample-canvas', 'sample-svg'];
        extra.mediaSafe = mediaIds.every((id) => {
          const el = document.getElementById(id);
          return el && !el.hasAttribute('data-ctp-bg') && !el.hasAttribute('data-ctp-tint') && getComputedStyle(el).filter === 'none';
        });
      }

      return { flavorAttr, bodyBg, text, extra };
    })()`);

    if (consoleErrors.length > 0 || pageErrors.length > 0) {
      throw new Error(`${spec.name}: console/page errors: ${JSON.stringify({ consoleErrors, pageErrors })}`);
    }
    if (summary.text.length < 40) {
      throw new Error(`${spec.name}: empty rendered page`);
    }
    if (summary.flavorAttr !== spec.expectedFlavor) {
      throw new Error(`${spec.name}: expected flavor "${spec.expectedFlavor}", got "${String(summary.flavorAttr)}"`);
    }
    if (spec.expectedTextSnippet && !summary.text.includes(spec.expectedTextSnippet)) {
      throw new Error(`${spec.name}: expected rendered text to include "${spec.expectedTextSnippet}"`);
    }

    if (spec.kind === 'gmail') {
      const expectedBg = spec.expectedFlavor === 'latte' ? '#eff1f5' : '#1e1e2e';
      const expectedUnreadRgb = spec.expectedFlavor === 'latte' ? 'rgb(239, 241, 245)' : 'rgb(30, 30, 46)';
      const expectedReadRgb = spec.expectedFlavor === 'latte' ? 'rgb(230, 233, 239)' : 'rgb(24, 24, 37)';
      if (summary.extra.gm3Bg !== expectedBg) {
        throw new Error(`${spec.name}: expected gm3Bg=${expectedBg}, got ${String(summary.extra.gm3Bg)}`);
      }
      if (summary.extra.unreadBg !== expectedUnreadRgb || summary.extra.readBg !== expectedReadRgb) {
        throw new Error(`${spec.name}: unread/read row bg mismatch: ${JSON.stringify(summary.extra)}`);
      }
      if (summary.extra.selectedBg === summary.extra.unreadBg || summary.extra.selectedBg === summary.extra.readBg) {
        throw new Error(`${spec.name}: selected row must visually differ from unread/read rows`);
      }
      if (
        /inset\s+[1-9]\d*px\s+0px\s+0px\s+0px|3px\s+0px\s+0px\s+0px\s+inset/i.test(
          `${String(summary.extra.unreadShadow)} ${String(summary.extra.selectedShadow)}`,
        )
      ) {
        throw new Error(
          `${spec.name}: invented left side highlight bar detected on Gmail row: ${JSON.stringify({ unreadShadow: summary.extra.unreadShadow, selectedShadow: summary.extra.selectedShadow })}`,
        );
      }
      if (summary.extra.photoFilter !== 'none') {
        throw new Error(`${spec.name}: Gmail email photo filter altered: ${String(summary.extra.photoFilter)}`);
      }
      if (spec.expectedFlavor === 'mocha' && summary.extra.newsletterColor !== 'rgb(76, 79, 105)') {
        throw new Error(`${spec.name}: white newsletter card lost dark ink on Mocha: ${String(summary.extra.newsletterColor)}`);
      }
    } else if (spec.kind === 'youtube') {
      const expectedBg = spec.expectedFlavor === 'latte' ? '#eff1f5' : '#1e1e2e';
      if (summary.extra.ytBaseBg !== expectedBg) {
        throw new Error(`${spec.name}: expected ytBaseBg=${expectedBg}, got ${String(summary.extra.ytBaseBg)}`);
      }
      if (summary.extra.videoFilter !== 'none') {
        throw new Error(`${spec.name}: YouTube video frame filter altered: ${String(summary.extra.videoFilter)}`);
      }
    } else if (spec.kind === 'github') {
      if (summary.extra.ghBg !== '#1e1e2e' || summary.extra.ghHeader !== '#11111b') {
        throw new Error(`${spec.name}: GitHub Mocha tokens mismatch: ${JSON.stringify(summary.extra)}`);
      }
    } else if (spec.kind === 'github-icons') {
      if (Number(summary.extra.taggedRows) < 20 || Number(summary.extra.svgDataUriCount) < 10) {
        throw new Error(`${spec.name}: expected >=20 tagged rows and >=10 rendered SVG data-URI icons: ${JSON.stringify(summary.extra)}`);
      }
      if (summary.extra.hasRawVscodeVar) {
        throw new Error(`${spec.name}: leaked unresolved var(--vscode-ctp-*) in icon stylesheet`);
      }
    } else if (spec.kind === 'options-icons') {
      if (!summary.extra.enableBtnPresent || Number(summary.extra.providerSwitches) !== 7) {
        throw new Error(`${spec.name}: missing Enable All Icons button or 7 platform switches: ${JSON.stringify(summary.extra)}`);
      }
      if (Number(summary.extra.previewImgCount) !== 10 || Number(summary.extra.previewLoadedCount) !== 10) {
        throw new Error(`${spec.name}: expected 10/10 loaded SVG preview icons: ${JSON.stringify(summary.extra)}`);
      }
    } else if (spec.kind === 'adaptive') {
      if (!summary.extra.mediaSafe) {
        throw new Error(`${spec.name}: media/SVG preservation failed`);
      }
      if (summary.extra.brandBtnBg !== 'rgb(37, 99, 235)') {
        throw new Error(`${spec.name}: saturated brand CTA altered: ${String(summary.extra.brandBtnBg)}`);
      }
      if (
        summary.extra.nestedHeaderBg !== 'rgba(0, 0, 0, 0)' ||
        summary.extra.nestedFooterBg !== 'rgba(0, 0, 0, 0)'
      ) {
        throw new Error(
          `${spec.name}: nested card header/footer got flat box-slapped: header=${String(summary.extra.nestedHeaderBg)} footer=${String(summary.extra.nestedFooterBg)}`,
        );
      }
      if (spec.expectedFlavor === 'mocha') {
        const tints = summary.extra.tints as Record<string, string | null>;
        if (
          tints.info !== 'blue' ||
          tints.warn !== 'yellow' ||
          tints.err !== 'red' ||
          tints.ok !== 'green'
        ) {
          throw new Error(`${spec.name}: light-pastel callout tint rescue mismatch: ${JSON.stringify(tints)}`);
        }
      }
      const ms = Number(summary.extra.injectionMs);
      if (ms < 0 || ms >= 50) {
        throw new Error(`${spec.name}: real Chromium cold-start injectionMs (${ms}ms) >= 50ms`);
      }
    }

    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const outputPath = path.join(outDir, spec.outputFile);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(outputPath, Buffer.from(String(shot.data ?? ''), 'base64'));

    return `[PASS] ${spec.name} -> ${outputPath} (flavor=${summary.flavorAttr}, bodyBg=${summary.bodyBg}, extra=${JSON.stringify(summary.extra)})`;
  } finally {
    cdp.close();
    await fetch(`http://127.0.0.1:${debugPort}/json/close/${target.id}`).catch(() => {});
  }
}

async function runLinkNavigationZeroFlashCheck(
  debugPort: number,
  baseUrl: string,
): Promise<string> {
  const targetRes = await fetch(
    `http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent('about:blank')}`,
    { method: 'PUT' },
  );
  const target = (await targetRes.json()) as { id: string; webSocketDebuggerUrl: string };
  const cdp = await CdpClient.connect(target.webSocketDebuggerUrl);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  try {
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error') {
        const args = (params.args as Array<{ value?: unknown; description?: string }>) ?? [];
        consoleErrors.push(args.map((a) => String(a.value ?? a.description ?? '')).join(' '));
      }
    });
    cdp.on('Runtime.exceptionThrown', (params) => {
      const details = params.exceptionDetails as { text?: string; exception?: { description?: string } };
      pageErrors.push(details.exception?.description ?? details.text ?? 'Uncaught page exception');
    });

    // 1. Cold load Page A -> native prepaint/mocha.css paints Mocha base before <body>, then content.js populates extension-private storage.session
    const loadA = new Promise<void>((resolve) => {
      cdp.on('Page.loadEventFired', () => resolve());
    });
    await cdp.send('Page.navigate', { url: `${baseUrl}/nav-page-a.html?flavor=mocha&accent=mauve` });
    await Promise.race([loadA, wait(5000)]);
    await wait(300);

    const pageACheck = await cdp.evaluate<{
      prepaintRootBg: string;
      sessionKeys: string[];
      hostLocalLen: number;
      hostSessionLen: number;
      finalBg: string;
    }>(`(() => ({
      prepaintRootBg: window.__ctpSyncBeforeBody?.rootBg ?? '',
      sessionKeys: Object.keys(window.__ctpSessionSnapshot ? window.__ctpSessionSnapshot() : {}),
      hostLocalLen: localStorage.length,
      hostSessionLen: sessionStorage.length,
      finalBg: getComputedStyle(document.documentElement).backgroundColor,
    }))()`);

    if (pageACheck.prepaintRootBg !== 'rgb(30, 30, 46)') {
      throw new Error(`Page A cold prepaint failed: expected rgb(30, 30, 46), got ${pageACheck.prepaintRootBg}`);
    }
    if (pageACheck.sessionKeys.some((k) => k.startsWith('ctp_warm_v2:'))) {
      throw new Error(`Non-curated 127.0.0.1 unexpectedly wrote warm-cache entries: ${JSON.stringify(pageACheck.sessionKeys)}`);
    }
    if (pageACheck.hostLocalLen !== 0 || pageACheck.hostSessionLen !== 0) {
      throw new Error(`Zero host storage invariant violated on Page A: localStorage=${pageACheck.hostLocalLen}, sessionStorage=${pageACheck.hostSessionLen}`);
    }

    // 2. Click real <a href="/nav-page-b.html"> link -> Page B mounts FULL CSS from extension-private storage.session with 0 host storage bytes & 0 RPC calls!
    const loadB = new Promise<void>((resolve) => {
      cdp.on('Page.loadEventFired', () => resolve());
    });
    await cdp.evaluate(`document.getElementById('nav-next-link').click()`);
    await Promise.race([loadB, wait(5000)]);
    await wait(250);

    const pageBCheck = await cdp.evaluate<{
      pathname: string;
      syncBeforeBody: {
        bodyExists: boolean;
        rootBg: string;
      };
      mountedStyle: {
        stylePresent: boolean;
        styleBytes: number;
        hasMarker: boolean;
        flavorAttr: string | null;
        rootBg: string;
      };
      hostLocalLen: number;
      hostSessionLen: number;
      rpcCalls: number;
      finalBg: string;
    }>(`(() => {
      const el = document.getElementById('ctp-ext-style');
      return {
        pathname: location.pathname,
        syncBeforeBody: window.__ctpSyncBeforeBody,
        mountedStyle: {
          stylePresent: Boolean(el),
          styleBytes: el && el.textContent ? el.textContent.length : 0,
          hasMarker: Boolean(el && (el.textContent || '').includes('zero-flash-nav-marker')),
          flavorAttr: document.documentElement.getAttribute('data-ctp-flavor'),
          rootBg: getComputedStyle(document.documentElement).backgroundColor,
        },
        hostLocalLen: localStorage.length,
        hostSessionLen: sessionStorage.length,
        rpcCalls: window.__ctpStyleRpcCalls,
        finalBg: getComputedStyle(document.documentElement).backgroundColor,
      };
    })()`);

    if (consoleErrors.length > 0 || pageErrors.length > 0) {
      throw new Error(`Zero-flash nav console/page errors: ${JSON.stringify({ consoleErrors, pageErrors })}`);
    }
    if (pageBCheck.pathname !== '/nav-page-b.html') {
      throw new Error(`Expected navigation to /nav-page-b.html, got ${pageBCheck.pathname}`);
    }
    if (pageBCheck.hostLocalLen !== 0 || pageBCheck.hostSessionLen !== 0) {
      throw new Error(`Zero host storage invariant violated on Page B: localStorage=${pageBCheck.hostLocalLen}, sessionStorage=${pageBCheck.hostSessionLen}`);
    }
    const sb = pageBCheck.syncBeforeBody;
    const mounted = pageBCheck.mountedStyle;
    if (
      sb.bodyExists !== false ||
      sb.rootBg !== 'rgb(30, 30, 46)' ||
      !mounted?.stylePresent ||
      !mounted.hasMarker ||
      mounted.flavorAttr !== 'mocha' ||
      mounted.rootBg !== 'rgb(30, 30, 46)'
    ) {
      throw new Error(`Page B zero-flash mount failed: ${JSON.stringify(pageBCheck)}`);
    }
    if (pageBCheck.rpcCalls !== 0) {
      throw new Error(`Expected 0 GET_STYLE_CSS RPC calls on warm navigation, got ${pageBCheck.rpcCalls}`);
    }

    return `[PASS] Zero-Flash Page A -> Link Click -> Page B (prepaint 0ms rootBg=${sb.rootBg}, mounted CSS=${mounted.styleBytes}B, hostStorage=0B, styleRpcCalls=${pageBCheck.rpcCalls})`;
  } finally {
    cdp.close();
    await fetch(`http://127.0.0.1:${debugPort}/json/close/${target.id}`).catch(() => {});
  }
}

async function main(): Promise<void> {
  const outDir = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_OUT_DIR;

  if (!fs.existsSync(path.join(DIST_CHROME, 'styles', 'youtube.json'))) {
    throw new Error('dist/chrome/styles/youtube.json missing — run npm run build:strict first.');
  }

  const binary = findChromiumBinary();
  if (!binary) {
    throw new Error('No local Chromium binary found on this machine.');
  }

  console.log(`Using Chromium: ${binary}`);
  const { server, baseUrl } = await startStaticServer();
  const { proc, debugPort, userDataDir } = await launchChromium(binary);

  const specs: CaptureSpec[] = [
    {
      name: 'Gmail GM3 Fix — Mocha on Default Light Gmail DOM',
      kind: 'gmail',
      urlPath: '/fixture-gmail.html?flavor=mocha&accent=mauve&native=light',
      outputFile: 'gmail-gm3-mocha-lightdom.png',
      expectedFlavor: 'mocha',
    },
    {
      name: 'Gmail GM3 Fix — Mocha on Built-In Dark Gmail DOM',
      kind: 'gmail',
      urlPath: '/fixture-gmail.html?flavor=mocha&accent=mauve&native=dark',
      outputFile: 'gmail-gm3-mocha-darkdom.png',
      expectedFlavor: 'mocha',
    },
    {
      name: 'Gmail GM3 Fix — Latte on Default Light Gmail DOM',
      kind: 'gmail',
      urlPath: '/fixture-gmail.html?flavor=latte&accent=blue&native=light',
      outputFile: 'gmail-gm3-latte-lightdom.png',
      expectedFlavor: 'latte',
    },
    {
      name: 'YouTube PR #2341 (Mocha + Mauve)',
      kind: 'youtube',
      urlPath: '/fixture-youtube.html?flavor=mocha&accent=mauve',
      outputFile: 'youtube-pr2341-mocha.png',
      expectedFlavor: 'mocha',
    },
    {
      name: 'YouTube PR #2341 (Latte + Blue)',
      kind: 'youtube',
      urlPath: '/fixture-youtube.html?flavor=latte&accent=blue',
      outputFile: 'youtube-pr2341-latte.png',
      expectedFlavor: 'latte',
    },
    {
      name: 'GitHub Upstream (Mocha + Mauve)',
      kind: 'github',
      urlPath: '/fixture-github.html?flavor=mocha&accent=mauve',
      outputFile: 'github-upstream-mocha.png',
      expectedFlavor: 'mocha',
    },
    {
      name: 'Adaptive Engine v2 Sample Page (Mocha + Mauve)',
      kind: 'adaptive',
      urlPath: '/fixture-adaptive.html?flavor=mocha&accent=mauve',
      outputFile: 'adaptive-v2-mocha.png',
      expectedFlavor: 'mocha',
    },
    {
      name: 'Adaptive Engine v2 Sample Page (Latte + Blue)',
      kind: 'adaptive',
      urlPath: '/fixture-adaptive.html?flavor=latte&accent=blue',
      outputFile: 'adaptive-v2-latte.png',
      expectedFlavor: 'latte',
    },
    {
      name: 'Popup UI — Redesigned YouTube Popover (Mocha)',
      kind: 'popup',
      urlPath: '/ui/popup/popup.html?flavor=mocha&accent=mauve&host=youtube.com',
      outputFile: 'popup-v2-mocha.png',
      expectedFlavor: 'mocha',
      expectedTextSnippet: 'Built-in theme',
    },
    {
      name: 'Options UI — Websites (129 Built-In Themes, Mocha)',
      kind: 'options',
      urlPath: '/ui/options/options.html?flavor=mocha&accent=mauve&tab=websites',
      outputFile: 'options-130-sites-mocha.png',
      expectedFlavor: 'mocha',
      expectedTextSnippet: '129 sites',
    },
    {
      name: 'Options UI — File Icons Tab (Mocha)',
      kind: 'options-icons',
      urlPath: '/ui/options/options.html?flavor=mocha&accent=mauve&tab=icons',
      outputFile: 'options-icons-mocha.png',
      expectedFlavor: 'mocha',
      expectedTextSnippet: 'Enable all',
    },
    {
      name: 'Options UI — File Icons Tab (Latte)',
      kind: 'options-icons',
      urlPath: '/ui/options/options.html?flavor=latte&accent=blue&tab=icons',
      outputFile: 'options-icons-latte.png',
      expectedFlavor: 'latte',
      expectedTextSnippet: 'Enable all',
    },
    {
      name: 'GitHub File Explorer Icons — 656-Icon Engine (Mocha)',
      kind: 'github-icons',
      urlPath: '/fixture-github-icons.html?flavor=mocha&accent=mauve',
      outputFile: 'github-file-explorer-icons-mocha.png',
      expectedFlavor: 'mocha',
      expectedTextSnippet: '656 File Explorer Icons Active',
    },
  ];

  try {
    for (const spec of specs) {
      const line = await runCapture(debugPort, baseUrl, outDir, spec);
      console.log(line);
    }
    const navLine = await runLinkNavigationZeroFlashCheck(debugPort, baseUrl);
    console.log(navLine);
  } finally {
    const exitPromise = new Promise<void>((resolve) => {
      if (proc.exitCode !== null) {
        resolve();
        return;
      }
      proc.once('exit', () => resolve());
      setTimeout(resolve, 1500);
    });
    proc.kill('SIGTERM');
    await exitPromise;
    server.close();
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Ignore transient OS temp cleanup locks after Chromium exit
    }
  }

  console.log(`\nVisual verification passed: ${specs.length}/${specs.length} screenshots captured at ${VIEWPORT_WIDTH}x${VIEWPORT_HEIGHT}.`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
