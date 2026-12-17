// @vitest-environment happy-dom
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearFileIconsPackCache,
  handleRuntimeMessage,
  setFileIconsPackLoader,
} from '../src/background/testing';
import {
  FILE_ICONS_ATTR,
  FILE_ICONS_OPEN_ATTR,
  FILE_ICONS_STYLE_ID,
  FileExplorerIconsEngine,
  ICON_CSS_VAR,
  MAX_DIRTY_TARGETS,
  OPEN_ICON_CSS_VAR,
  resetFileIconsPackCache,
} from '../src/content/file-explorer-icons';
import { getReplacementsForProvider } from '../src/content/file-icons/providers';
import { FileIconsStyleSheetManager } from '../src/content/file-icons/styles';
import {
  CONTENT_OBSERVERS_ACTIVE_KEY,
  CONTENT_SETTINGS_ACTIVE_KEY,
} from '../src/content/file-icons-bridge';
import {
  FILE_ICONS_RUNTIME_KEY,
  FileIconsRuntimeController,
  mountFileIconsRuntime,
} from '../src/content/file-icons-entry';
import {
  ContentThemeController,
  createContentController,
  type FallbackTransport,
} from '../src/content/testing';
import { createDefaultSettings } from '../src/shared/defaults';
import {
  FILE_EXPLORER_PROVIDER_IDS,
  areAllFileExplorerProvidersEnabled,
  countEnabledFileExplorerProviders,
  createDefaultFileExplorerIconsConfig,
  disableAllFileExplorerIcons,
  enableAllFileExplorerIcons,
  expandFileIconsAssociations,
  matchFileExplorerProvider,
  renderPackFileIconSvg,
  resolveFileIconName,
  svgToDataUri,
} from '../src/shared/file-icons';
import {
  FILE_EXPLORER_PROVIDERS,
  LIVE_ICON_PREVIEW_SPECS,
} from '../src/shared/file-icons-meta';
import { FLAVOR_IDS, PALETTES } from '../src/shared/palette';
import { computeFileIconsMatchPatterns } from '../src/shared/prepaint';
import {
  exportSettingsJson,
  importSettingsJson,
  migrateSettings,
  resolveEffectiveConfig,
} from '../src/shared/storage';
import type {
  ExtensionSettings,
  FileExplorerProviderId,
  FileIconsPack,
} from '../src/shared/types';

const ROOT = process.cwd();
const GENERATED_PACK_PATH = path.join(
  ROOT,
  'generated',
  'icons',
  'file-explorer-icons.json',
);
const VENDOR_ICONS_DIR = path.join(
  ROOT,
  'vendor',
  'catppuccin-file-explorer-icons',
);
const OPTIONS_HTML_PATH = path.join(ROOT, 'src', 'ui', 'options', 'options.html');

function loadRealIconsPack(): FileIconsPack {
  return JSON.parse(fs.readFileSync(GENERATED_PACK_PATH, 'utf8')) as FileIconsPack;
}

function resetDom(): void {
  document.documentElement.innerHTML = '<head></head><body></body>';
  for (const attr of Array.from(document.documentElement.attributes)) {
    document.documentElement.removeAttribute(attr.name);
  }
}

describe('Compiled 656-icon Catppuccin File Explorer Icons pack audit', () => {
  const pack = loadRealIconsPack();

  it('ships all 656 icons, all 2,372 associations, 0 broken targets, and MIT attribution files', () => {
    expect([1, 2]).toContain(pack.version);
    expect(pack.iconCount).toBe(656);
    expect(Object.keys(pack.icons)).toHaveLength(656);

    const expanded = expandFileIconsAssociations(pack);
    const fileNameCount = Object.keys(expanded.fileNames).length;
    const fileExtCount = Object.keys(expanded.fileExtensions).length;
    const folderNameCount = Object.keys(expanded.folderNames).length;
    const langIdCount = Object.keys(expanded.languageIds).length;

    expect(fileNameCount).toBe(1084);
    expect(fileExtCount).toBe(729);
    expect(folderNameCount).toBe(421);
    expect(langIdCount).toBe(138);
    expect(fileNameCount + fileExtCount + folderNameCount + langIdCount).toBe(2372);

    // Core fallback & preview icons must exist
    for (const coreId of [
      '_file',
      '_folder',
      '_folder_open',
      'folder_git',
      'folder_git_open',
      'symlink',
      'folder_symlink',
      'folder_symlink_open',
      ...LIVE_ICON_PREVIEW_SPECS.flatMap((spec) =>
        spec.genericFallbackId ? [spec.iconId, spec.genericFallbackId] : [spec.iconId],
      ),
    ]) {
      expect(pack.icons[coreId], `Missing core icon "${coreId}"`).toBeTruthy();
    }

    // Every association target must resolve to an existing icon in pack.icons
    const ownHas = Object.prototype.hasOwnProperty;
    for (const [groupName, table] of Object.entries(expanded) as [
      string,
      Readonly<Record<string, string>>,
    ][]) {
      for (const [key, iconId] of Object.entries(table)) {
        expect(key, `${groupName} key must be lowercase`).toBe(key.toLowerCase());
        expect(
          ownHas.call(pack.icons, iconId),
          `Broken ${groupName}["${key}"] -> "${iconId}"`,
        ).toBe(true);
      }
    }

    // Vendored MIT attribution files exist
    for (const licenseFile of ['LICENSE', 'COPYING.md', 'vscode-icons-LICENSE']) {
      const abs = path.join(VENDOR_ICONS_DIR, licenseFile);
      expect(fs.existsSync(abs), `Missing ${licenseFile}`).toBe(true);
      expect(fs.readFileSync(abs, 'utf8')).toContain('MIT');
    }
  });

  it('resolves EVERY var(--vscode-ctp-*) token across all 656 icons for all 4 flavors and monochrome, leaving 0 raw vars in data URIs', () => {
    const iconEntries = Object.entries(pack.icons);

    for (const flavor of FLAVOR_IDS) {
      const palette = PALETTES[flavor];
      for (const [iconId, svgTemplate] of iconEntries) {
        const rendered = renderPackFileIconSvg(pack, iconId, flavor, false);
        expect(rendered, `${iconId} (${flavor}) unresolved var()`).not.toContain(
          'var(--vscode-ctp-',
        );
        expect(rendered, `${iconId} (${flavor}) unresolved v2 token`).not.toMatch(
          /~[0-9a-f]/,
        );
        expect(rendered, `${iconId} (${flavor}) starts with <svg`).toMatch(/^<svg\b/);

        const mono = renderPackFileIconSvg(pack, iconId, flavor, true);
        expect(mono, `${iconId} (${flavor} mono) unresolved var()`).not.toContain(
          'var(--vscode-ctp-',
        );
        if (
          svgTemplate.includes('var(--vscode-ctp-') ||
          /~[0-9a-f]/.test(svgTemplate)
        ) {
          expect(mono, `${iconId} (${flavor} mono) uses text hex`).toContain(
            palette.colors.text.hex,
          );
        }
      }

      // Verify exact color mapping on TypeScript icon & data URI encoding
      const tsRendered = renderPackFileIconSvg(pack, 'typescript', flavor, false);
      expect(tsRendered).toContain(palette.colors.blue.hex);
      const uri = svgToDataUri(tsRendered);
      expect(uri.startsWith('data:image/svg+xml,')).toBe(true);
      expect(uri).not.toContain('#');
      expect(uri).not.toContain('"');
      expect(uri).not.toContain('var(--vscode-ctp-');
    }
  });
});

describe('File Explorer Icons config, migration, provider matcher & name resolver', () => {
  const pack = loadRealIconsPack();

  it('defaults to enabled-all (7/7 platforms), supports Disable All / Enable All, preserves explicit false, and migrates legacy settings cleanly', () => {
    const def = createDefaultFileExplorerIconsConfig();
    expect(def.enabled).toBe(true);
    expect(def.specificFolders).toBe(true);
    expect(def.monochrome).toBe(false);
    expect(def.customDomains).toEqual([]);
    expect(countEnabledFileExplorerProviders(def)).toBe(7);
    expect(areAllFileExplorerProvidersEnabled(def)).toBe(true);
    for (const id of FILE_EXPLORER_PROVIDER_IDS) {
      expect(def.providers[id]).toBe(true);
    }

    const allOn = enableAllFileExplorerIcons({
      specificFolders: false,
      monochrome: true,
      customDomains: ['git.company.com'],
    });
    expect(allOn.enabled).toBe(true);
    expect(countEnabledFileExplorerProviders(allOn)).toBe(7);
    expect(areAllFileExplorerProvidersEnabled(allOn)).toBe(true);
    for (const id of FILE_EXPLORER_PROVIDER_IDS) {
      expect(allOn.providers[id]).toBe(true);
    }
    expect(allOn.specificFolders).toBe(false);
    expect(allOn.monochrome).toBe(true);
    expect(allOn.customDomains).toEqual(['git.company.com']);

    const allOff = disableAllFileExplorerIcons(allOn);
    expect(allOff.enabled).toBe(false);
    expect(countEnabledFileExplorerProviders(allOff)).toBe(0);
    expect(areAllFileExplorerProvidersEnabled(allOff)).toBe(false);
    expect(allOff.customDomains).toEqual(['git.company.com']);

    // Legacy settings without `fileExplorerIcons` backfill the enabled-all default cleanly
    const legacy = migrateSettings({
      globalEnabled: true,
      flavor: 'mocha',
      accent: 'mauve',
      version: 1,
    });
    expect(legacy.fileExplorerIcons).toEqual(createDefaultFileExplorerIconsConfig());
    expect(legacy.fileExplorerIcons.enabled).toBe(true);
    expect(countEnabledFileExplorerProviders(legacy.fileExplorerIcons)).toBe(7);

    // Explicitly saved disabled settings are faithfully preserved
    const preservedOff = migrateSettings({
      ...createDefaultSettings(),
      fileExplorerIcons: disableAllFileExplorerIcons(),
    });
    expect(preservedOff.fileExplorerIcons.enabled).toBe(false);
    expect(countEnabledFileExplorerProviders(preservedOff.fileExplorerIcons)).toBe(0);

    // Dirty values & custom domains are sanitized cleanly and round-trip via export/import
    const sanitized = migrateSettings({
      ...createDefaultSettings(),
      fileExplorerIcons: {
        enabled: true,
        providers: {
          github: true,
          gitlab: 'yes' as unknown as boolean,
          gitea: false,
          forgejo: true,
          bitbucket: false,
          tangled: false,
          sourcehut: true,
        },
        specificFolders: false,
        monochrome: true,
        customDomains: [
          'https://Git.Company.COM/org/repo',
          'git.company.com',
          'invalid host with spaces',
          'forgejo.local.',
        ],
      },
    });
    expect(sanitized.fileExplorerIcons.enabled).toBe(true);
    expect(sanitized.fileExplorerIcons.providers.github).toBe(true);
    expect(sanitized.fileExplorerIcons.providers.gitlab).toBe(true); // falls back to default (true)
    expect(sanitized.fileExplorerIcons.providers.gitea).toBe(false); // explicit false preserved
    expect(sanitized.fileExplorerIcons.providers.bitbucket).toBe(false);
    expect(sanitized.fileExplorerIcons.providers.forgejo).toBe(true);
    expect(sanitized.fileExplorerIcons.customDomains).toEqual([
      'git.company.com',
      'forgejo.local',
    ]);

    const json = exportSettingsJson(sanitized);
    const reimported = importSettingsJson(json);
    expect(reimported.ok).toBe(true);
    if (reimported.ok) {
      expect(reimported.settings.fileExplorerIcons).toEqual(
        sanitized.fileExplorerIcons,
      );
    }

    const effective = resolveEffectiveConfig(sanitized, 'github.com', true);
    expect(effective.fileExplorerIcons).toEqual(sanitized.fileExplorerIcons);
  });

  it('matches all 7 built-in platforms and self-hosted customDomains accurately', () => {
    const allOn = enableAllFileExplorerIcons({ customDomains: ['git.internal.dev'] });
    expect(FILE_EXPLORER_PROVIDERS).toHaveLength(7);

    const builtInCases: Array<[string, string]> = [
      ['github.com', 'github'],
      ['www.github.com', 'github'],
      ['gitlab.com', 'gitlab'],
      ['gitea.com', 'gitea'],
      ['codeberg.org', 'forgejo'],
      ['bitbucket.org', 'bitbucket'],
      ['tangled.org', 'tangled'],
      ['git.sr.ht', 'sourcehut'],
      ['hg.sr.ht', 'sourcehut'],
      ['git.internal.dev', 'custom'],
      ['sub.git.internal.dev', 'custom'],
    ];

    for (const [host, expected] of builtInCases) {
      expect(matchFileExplorerProvider(host, allOn), host).toBe(expected);
    }

    expect(matchFileExplorerProvider('example.com', allOn)).toBeNull();
    expect(matchFileExplorerProvider('mygithub.com', allOn)).toBeNull();
    expect(
      matchFileExplorerProvider('github.com', disableAllFileExplorerIcons(allOn)),
    ).toBeNull();

    // Disabling one provider disables only that provider
    const withoutGithub = {
      ...allOn,
      providers: { ...allOn.providers, github: false },
    };
    expect(matchFileExplorerProvider('github.com', withoutGithub)).toBeNull();
    expect(matchFileExplorerProvider('gitlab.com', withoutGithub)).toBe('gitlab');
  });

  it('resolves exact vscode-icons precedence (files, multi-part extensions, folders, open variants, submodules, symlinks, prototype safety)', () => {
    expect(resolveFileIconName(pack, 'package.json', 'file')).toBe('package-json');
    expect(resolveFileIconName(pack, 'Dockerfile', 'file')).toBe('docker');
    expect(resolveFileIconName(pack, '.gitignore', 'file')).toBe('git');
    expect(resolveFileIconName(pack, 'index.ts', 'file')).toBe('typescript');
    expect(resolveFileIconName(pack, 'index.spec.ts', 'file')).toBe('typescript-test');
    expect(resolveFileIconName(pack, 'main.rs', 'file')).toBe('rust');
    expect(resolveFileIconName(pack, 'README.md', 'file')).toBe('readme');
    expect(resolveFileIconName(pack, 'unknown.zzzz123', 'file')).toBe('_file');

    // Folders (closed & open, collapsed paths, LRM markers, specificFolders off)
    expect(resolveFileIconName(pack, 'src', 'folder', { isOpen: false })).toBe('folder_src');
    expect(resolveFileIconName(pack, 'src', 'folder', { isOpen: true })).toBe('folder_src_open');
    expect(resolveFileIconName(pack, '.github/', 'folder', { isOpen: false })).toBe(
      'folder_github',
    );
    expect(resolveFileIconName(pack, '\u200Esrc/tests/', 'folder', { isOpen: true })).toBe(
      'folder_tests_open',
    );
    expect(
      resolveFileIconName(pack, 'src', 'folder', {
        isOpen: false,
        specificFolders: false,
      }),
    ).toBe('_folder');
    expect(
      resolveFileIconName(pack, 'src', 'folder', {
        isOpen: true,
        specificFolders: false,
      }),
    ).toBe('_folder_open');

    // Submodules & symlinks
    expect(resolveFileIconName(pack, 'vendor/sub', 'submodule', { isOpen: false })).toBe(
      'folder_git',
    );
    expect(resolveFileIconName(pack, 'vendor/sub', 'submodule', { isOpen: true })).toBe(
      'folder_git_open',
    );
    expect(resolveFileIconName(pack, 'link.txt', 'symlink')).toBe('symlink');

    // Prototype keys must never crash or match Object.prototype methods
    expect(resolveFileIconName(pack, 'constructor', 'file')).toBe('_file');
    expect(resolveFileIconName(pack, '__proto__', 'folder')).toBe('_folder');
    expect(resolveFileIconName(pack, 'toString', 'file')).toBe('_file');
  });
});

describe('Background GET_FILE_ICONS_PACK caching, deduplication & error handling', () => {
  const pack = loadRealIconsPack();

  beforeEach(() => {
    clearFileIconsPackCache();
    setFileIconsPackLoader(null);
  });

  afterEach(() => {
    clearFileIconsPackCache();
    setFileIconsPackLoader(null);
  });

  it('serves the 656-icon pack, caches in memory, and deduplicates concurrent in-flight loads', async () => {
    let calls = 0;
    setFileIconsPackLoader(async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 10));
      return pack;
    });

    const [res1, res2] = await Promise.all([
      handleRuntimeMessage({ type: 'GET_FILE_ICONS_PACK' }, {}),
      handleRuntimeMessage({ type: 'GET_FILE_ICONS_PACK' }, {}),
    ]);
    expect(calls).toBe(1);
    expect(res1.ok).toBe(true);
    expect(res2.ok).toBe(true);
    if (res1.ok && 'pack' in res1) {
      expect(res1.pack.iconCount).toBe(656);
    }

    // Subsequent call hits cache with zero extra loader invocations
    const res3 = await handleRuntimeMessage({ type: 'GET_FILE_ICONS_PACK' }, {});
    expect(calls).toBe(1);
    expect(res3.ok).toBe(true);
  });

  it('returns structured ok:false error when icon pack fails to load', async () => {
    setFileIconsPackLoader(async () => null);
    const res = await handleRuntimeMessage({ type: 'GET_FILE_ICONS_PACK' }, {});
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toMatch(/file explorer icons? pack/i);
    }
  });
});

describe('FileExplorerIconsEngine across all 7 platforms + custom domains', () => {
  const pack = loadRealIconsPack();

  beforeEach(() => {
    resetDom();
    resetFileIconsPackCache();
  });

  afterEach(() => {
    resetDom();
    resetFileIconsPackCache();
  });

  function createEngine(
    fetchPackFn?: () => Promise<{ ok: true; pack: FileIconsPack } | { ok: false; error: string }>,
    onCspFallbackCss?: (css: string) => void,
  ): { engine: FileExplorerIconsEngine; fetchSpy: ReturnType<typeof vi.fn> } {
    const fetchSpy = vi.fn(
      fetchPackFn ?? (async () => ({ ok: true as const, pack })),
    );
    const engine = new FileExplorerIconsEngine({
      doc: document,
      win: window,
      fetchPackFn: fetchSpy,
      disableObserver: true,
      onCspFallbackCss,
    });
    return { engine, fetchSpy };
  }

  it('does ZERO IPC when disabled (provider === null) and leaves zero DOM artifacts', () => {
    const { engine, fetchSpy } = createEngine();
    engine.sync({
      provider: null,
      flavor: 'mocha',
      specificFolders: true,
      monochrome: false,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(document.getElementById(FILE_ICONS_STYLE_ID)).toBeNull();
    expect(engine.getStyledCount()).toBe(0);
  });

  it('themes GitHub rows (main table, side tree closed/open, PR tree, release assets) SPA-safely without mutating child nodes', async () => {
    document.body.innerHTML = `
      <div class="react-directory-filename-column" id="gh-dir">
        <svg class="icon-directory"><path d="M0 0h16v16H0z"/></svg>
        <div class="react-directory-filename-cell"><a href="/org/repo/tree/main/src">src</a></div>
      </div>
      <div class="react-directory-filename-column" id="gh-file">
        <svg class="octicon-file"><path d="M0 0h16v16H0z"/></svg>
        <div class="react-directory-filename-cell"><a href="/org/repo/blob/main/index.ts">index.ts</a></div>
      </div>
      <div class="react-directory-filename-column" id="gh-sub">
        <svg class="octicon-file-submodule"><path d="M0 0h16v16H0z"/></svg>
        <div class="react-directory-filename-cell"><a aria-label="vendor (Submodule)" href="/org/sub">vendor</a></div>
      </div>
      <ul aria-label="Files">
        <li>
          <div class="PRIVATE_TreeView-item-content" id="gh-tree-open">
            <span class="PRIVATE_TreeView-item-visual"><svg class="octicon-file-directory-open-fill"></svg></span>
            <span class="PRIVATE_TreeView-item-content-text">.github</span>
          </div>
        </li>
      </ul>
      <li class="Box-row" id="gh-release">
        <svg class="octicon-package"></svg>
        <a href="/org/repo/releases/download/v1.0.0/bundle.zip">Source</a>
      </li>
    `;

    const initialChildCounts = ['gh-dir', 'gh-file', 'gh-sub', 'gh-tree-open', 'gh-release'].map(
      (id) => document.getElementById(id)!.children.length,
    );

    const { engine, fetchSpy } = createEngine();
    engine.sync({
      provider: 'github',
      flavor: 'mocha',
      specificFolders: true,
      monochrome: false,
    });
    await engine.flushPending();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(document.getElementById('gh-dir')?.getAttribute(FILE_ICONS_ATTR)).toBe('folder_src');
    expect(document.getElementById('gh-file')?.getAttribute(FILE_ICONS_ATTR)).toBe('typescript');
    expect(document.getElementById('gh-sub')?.getAttribute(FILE_ICONS_ATTR)).toBe('folder_git');
    expect(document.getElementById('gh-tree-open')?.getAttribute(FILE_ICONS_ATTR)).toBe(
      'folder_github',
    );
    expect(document.getElementById('gh-tree-open')?.getAttribute(FILE_ICONS_OPEN_ATTR)).toBe('1');
    expect(document.getElementById('gh-release')?.getAttribute(FILE_ICONS_ATTR)).toBe('zip');
    expect(engine.getStyledCount()).toBe(5);

    // SPA safety: child node counts untouched
    const afterChildCounts = ['gh-dir', 'gh-file', 'gh-sub', 'gh-tree-open', 'gh-release'].map(
      (id) => document.getElementById(id)!.children.length,
    );
    expect(afterChildCounts).toEqual(initialChildCounts);

    // Style sheet only emits usedIcons (5 icons, NOT all 656!) and contains zero raw var(--vscode-ctp-*)
    const styleEl = document.getElementById(FILE_ICONS_STYLE_ID);
    expect(styleEl).not.toBeNull();
    const css = styleEl!.textContent ?? '';
    expect(engine.getUsedIcons().length).toBe(5);
    expect(css).toContain(ICON_CSS_VAR);
    expect(css).toContain(OPEN_ICON_CSS_VAR);
    expect(css).toContain(PALETTES.mocha.colors.blue.hex.replace('#', '%23'));
    expect(css).not.toContain('var(--vscode-ctp-');
    expect(css).not.toContain('[data-catppuccin-file-explorer-icons="haskell"]');

    // Hot-swap flavor -> latte, monochrome -> true, specificFolders -> false (0 extra IPC!)
    const t0 = performance.now();
    engine.sync({
      provider: 'github',
      flavor: 'latte',
      specificFolders: true,
      monochrome: false,
    });
    const hotSwapMs = performance.now() - t0;
    expect(hotSwapMs).toBeLessThan(25);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(styleEl!.textContent).toContain(PALETTES.latte.colors.blue.hex.replace('#', '%23'));

    engine.sync({
      provider: 'github',
      flavor: 'latte',
      specificFolders: false,
      monochrome: true,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(document.getElementById('gh-dir')?.getAttribute(FILE_ICONS_ATTR)).toBe('_folder');
    expect(styleEl!.textContent).toContain(PALETTES.latte.colors.text.hex.replace('#', '%23'));

    // Clean full teardown leaves zero residue
    engine.teardown();
    expect(document.getElementById(FILE_ICONS_STYLE_ID)).toBeNull();
    expect(document.querySelectorAll(`[${FILE_ICONS_ATTR}]`)).toHaveLength(0);
    expect(document.querySelectorAll(`[${FILE_ICONS_OPEN_ATTR}]`)).toHaveLength(0);
    expect(engine.getStyledCount()).toBe(0);
  });

  it('themes GitLab, Gitea, Forgejo/Codeberg, Bitbucket, Tangled, SourceHut, and custom self-hosted domains accurately', async () => {
    const platformFixtures: Array<{
      provider: 'gitlab' | 'gitea' | 'forgejo' | 'bitbucket' | 'tangled' | 'sourcehut' | 'custom';
      html: string;
      assertions: Array<{ id: string; expectedIcon: string; expectedOpen?: string | null }>;
    }> = [
      {
        provider: 'gitlab',
        html: `
          <table class="tree-table"><tr class="tree-item" id="gl-file">
            <td class="tree-item-file-name">
              <span><svg><use href="#doc"></use></svg></span>
              <a class="tree-item-link">\u200EDockerfile</a>
            </td>
          </tr></table>
          <div class="file-tree-browser"><div class="repository-tree-list">
            <div class="file-row folder is-open" id="gl-dir">
              <svg></svg><span class="file-row-name">\u200Edocs</span>
            </div>
          </div></div>
        `,
        assertions: [
          { id: 'gl-file', expectedIcon: 'docker' },
          { id: 'gl-dir', expectedIcon: 'folder_docs', expectedOpen: '1' },
        ],
      },
      {
        provider: 'gitea',
        html: `
          <table id="repo-files-table">
            <tr class="repo-file-item" id="gt-dir">
              <td class="name"><svg class="svg octicon-file-directory-fill"></svg><a href="/tests">tests</a></td>
            </tr>
            <tr class="repo-file-item" id="gt-file">
              <td class="name"><svg class="svg octicon-file"></svg><a href="/Cargo.toml">Cargo.toml</a></td>
            </tr>
          </table>
          <div class="view-file-tree-items">
            <div class="tree-item type-directory" id="gt-open">
              <span class="item-toggle"><svg class="octicon-chevron-down"></svg></span>
              <span class="item-content"><svg class="svg"></svg><span class="gt-ellipsis">src</span></span>
            </div>
          </div>
        `,
        assertions: [
          { id: 'gt-dir', expectedIcon: 'folder_tests' },
          { id: 'gt-file', expectedIcon: 'cargo' },
          { id: 'gt-open', expectedIcon: 'folder_src', expectedOpen: '1' },
        ],
      },
      {
        provider: 'forgejo',
        html: `
          <table id="repo-files-table">
            <tr class="entry" id="fg-dir">
              <td class="name"><svg class="svg octicon-file-directory-fill"></svg><a href="/scripts">scripts</a></td>
            </tr>
            <tr class="entry" id="fg-file">
              <td class="name"><svg class="svg octicon-file"></svg><a href="/main.rs">main.rs</a></td>
            </tr>
          </table>
        `,
        assertions: [
          { id: 'fg-dir', expectedIcon: 'folder_scripts' },
          { id: 'fg-file', expectedIcon: 'rust' },
        ],
      },
      {
        provider: 'bitbucket',
        html: `
          <table data-qa="repository-directory">
            <tr id="bb-dir"><td><svg></svg><a aria-label="Directory, src">src</a></td></tr>
            <tr id="bb-file"><td><svg></svg><a aria-label="File, package.json">package.json</a></td></tr>
          </table>
          <div data-qa="bk-file__header" id="bb-header">
            <div><svg></svg></div>
            <span>README.md</span>
            <div><button aria-label="Copy File Path"></button></div>
          </div>
        `,
        assertions: [
          { id: 'bb-dir', expectedIcon: 'folder_src' },
          { id: 'bb-file', expectedIcon: 'package-json' },
          { id: 'bb-header', expectedIcon: 'readme' },
        ],
      },
      {
        provider: 'tangled',
        html: `
          <div class="file-tree">
            <div class="tree-entry" data-kind="directory" id="tg-dir"><span class="tree-icon"></span><span class="tree-name">src</span></div>
            <div class="tree-entry" data-kind="file" id="tg-file"><span class="tree-icon"></span><span class="tree-name">app.py</span></div>
            <div class="tree-entry" data-kind="submodule" id="tg-sub"><span class="tree-icon"></span><span class="tree-name">sub</span></div>
            <div class="tree-entry" data-kind="symlink" id="tg-sym"><span class="tree-icon"></span><span class="tree-name">alias</span></div>
          </div>
          <div class="diff-file-tree">
            <div class="tree-directory" aria-expanded="true" id="tg-diff-open"><span class="tree-name">docs</span></div>
          </div>
        `,
        assertions: [
          { id: 'tg-dir', expectedIcon: 'folder_src' },
          { id: 'tg-file', expectedIcon: 'python' },
          { id: 'tg-sub', expectedIcon: 'folder_git' },
          { id: 'tg-sym', expectedIcon: 'symlink' },
          { id: 'tg-diff-open', expectedIcon: 'folder_docs', expectedOpen: '1' },
        ],
      },
      {
        provider: 'sourcehut',
        html: `
          <div class="tree-list">
            <div class="name" id="sh-first-no-prev"><a href="/Makefile">Makefile</a></div>
          </div>
          <div class="tree-list">
            <div class="mode"><span title="040000">drwxr-xr-x</span></div>
            <div class="name tree" id="sh-dir"><a href="/src/">src/</a></div>
            <div class="mode"><span title="160000">m---------</span></div>
            <div class="name commit" id="sh-sub"><a href="/sub">sub</a></div>
            <div class="mode"><span title="120000">lrwxrwxrwx</span></div>
            <div class="name" id="sh-sym"><a href="/link">link</a></div>
            <div class="mode"><span title="100644">-rw-r--r--</span></div>
            <div class="name" id="sh-file"><a href="/Makefile">Makefile</a></div>
          </div>
        `,
        assertions: [
          { id: 'sh-first-no-prev', expectedIcon: 'makefile' },
          { id: 'sh-dir', expectedIcon: 'folder_src' },
          { id: 'sh-sub', expectedIcon: 'folder_git' },
          { id: 'sh-sym', expectedIcon: 'symlink' },
          { id: 'sh-file', expectedIcon: 'makefile' },
        ],
      },
      {
        provider: 'custom',
        html: `
          <table id="repo-files-table">
            <tr class="entry" id="cust-fg">
              <td class="name"><svg class="svg octicon-file"></svg><a href="/ci.yml">ci.yml</a></td>
            </tr>
          </table>
          <div class="react-directory-filename-column" id="cust-gh">
            <svg class="icon-directory"></svg>
            <div class="react-directory-filename-cell"><a href="/src">src</a></div>
          </div>
        `,
        assertions: [
          { id: 'cust-fg', expectedIcon: 'yaml' },
          { id: 'cust-gh', expectedIcon: 'folder_src' },
        ],
      },
    ];

    for (const fixture of platformFixtures) {
      resetDom();
      document.body.innerHTML = fixture.html;
      const { engine } = createEngine();
      engine.sync({
        provider: fixture.provider,
        flavor: 'mocha',
        specificFolders: true,
        monochrome: false,
      });
      await engine.flushPending();

      for (const check of fixture.assertions) {
        const el = document.getElementById(check.id);
        expect(
          el?.getAttribute(FILE_ICONS_ATTR),
          `${fixture.provider} #${check.id}`,
        ).toBe(check.expectedIcon);
        if (check.expectedOpen !== undefined) {
          expect(
            el?.getAttribute(FILE_ICONS_OPEN_ATTR),
            `${fixture.provider} #${check.id} open`,
          ).toBe(check.expectedOpen);
        }
      }
      engine.teardown();
    }
  });

  it('wires ContentThemeController top-frame guard, CSP supplementary fallback, and PageDiagnostics', async () => {
    document.body.innerHTML = `
      <div class="react-directory-filename-column">
        <svg class="icon-directory"></svg>
        <div class="react-directory-filename-cell"><a>src</a></div>
      </div>
      <div class="react-directory-filename-column">
        <svg class="octicon-file"></svg>
        <div class="react-directory-filename-cell"><a>tsconfig.json</a></div>
      </div>
    `;

    const settings: ExtensionSettings = {
      ...createDefaultSettings(),
      flavor: 'mocha',
      accent: 'mauve',
      fileExplorerIcons: enableAllFileExplorerIcons(),
    };

    const fetchIconsSpy = vi.fn(async () => ({ ok: true as const, pack }));
    const fileIconsBridge = new FileIconsRuntimeController({
      doc: document,
      win: window,
      hostname: 'github.com',
      loadSettingsFn: async () => settings,
      fetchFileIconsPackFn: fetchIconsSpy,
      disableObserver: true,
      disableMediaWatcher: true,
    });
    const controller: ContentThemeController = createContentController({
      doc: document,
      win: window,
      url: 'https://github.com/catppuccin/userstyles',
      hostname: 'github.com',
      isTopFrame: true,
      loadSettingsFn: async () => settings,
      fetchStyleCssFn: async () => ({
        ok: true,
        css: ':root{--bgColor-default:#1e1e2e;}',
        renderMs: 0.4,
        bytes: 31,
      }),
      fileIconsBridge,
      disableObservers: true,
    });

    await controller.start();
    await fileIconsBridge.flushPending();

    const diag = controller.getDiagnostics();
    expect(diag.fileIconsProvider).toBe('github');
    expect(diag.fileIconsCount).toBe(2);
    expect(fetchIconsSpy).toHaveBeenCalledTimes(1);

    // Subframe must NEVER run FileExplorerIconsEngine
    const subFetchSpy = vi.fn(async () => ({ ok: true as const, pack }));
    const subBridge = new FileIconsRuntimeController({
      doc: document,
      win: window,
      hostname: 'github.com',
      loadSettingsFn: async () => settings,
      fetchFileIconsPackFn: subFetchSpy,
      disableObserver: true,
      disableMediaWatcher: true,
    });
    const subController = createContentController({
      doc: document,
      win: window,
      url: 'https://github.com/catppuccin/userstyles',
      hostname: 'github.com',
      isTopFrame: false,
      loadSettingsFn: async () => settings,
      fetchStyleCssFn: async () => ({ ok: true, css: '', renderMs: 0.1, bytes: 0 }),
      fileIconsBridge: subBridge,
      disableObservers: true,
    });
    await subController.start();
    expect(subFetchSpy).not.toHaveBeenCalled();
    expect(subController.getDiagnostics().fileIconsProvider).toBeNull();
    subController.destroy();
    subBridge.destroy();

    controller.destroy();
    fileIconsBridge.destroy();
    expect(document.getElementById(FILE_ICONS_STYLE_ID)).toBeNull();

    // CSP supplementary fallback verification across the isolated-world bridge
    const inserted: string[] = [];
    const fallbackTransport: FallbackTransport = {
      insertCss: async (css) => {
        inserted.push(css);
        return { ok: true, bytes: css.length };
      },
      removeCss: async () => ({ ok: true, removed: true }),
    };
    const origCreate = document.createElement.bind(document);
    const createSpy = vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
      const el = origCreate(tagName);
      if (tagName.toLowerCase() === 'style') {
        Object.defineProperty(el, 'sheet', { value: null, configurable: true });
      }
      return el;
    });
    try {
      const cspSettings: ExtensionSettings = {
        ...settings,
        fileExplorerIcons: enableAllFileExplorerIcons({
          customDomains: ['git.company.example'],
        }),
      };
      const cspBridge = new FileIconsRuntimeController({
        doc: document,
        win: window,
        hostname: 'git.company.example',
        loadSettingsFn: async () => cspSettings,
        fetchFileIconsPackFn: async () => ({ ok: true as const, pack }),
        disableObserver: true,
        disableMediaWatcher: true,
      });
      const cspCtrl = createContentController({
        doc: document,
        win: window,
        url: 'https://git.company.example/repo',
        hostname: 'git.company.example',
        isTopFrame: true,
        loadSettingsFn: async () => cspSettings,
        fileIconsBridge: cspBridge,
        fallbackTransport,
        disableObservers: true,
      });
      await cspCtrl.start();
      await cspBridge.flushPending();
      await cspCtrl.flushFallback();

      expect(cspBridge.isUsingCspFallback()).toBe(true);
      expect(inserted.some((css) => css.includes(ICON_CSS_VAR))).toBe(true);
      cspCtrl.destroy();
      cspBridge.destroy();
    } finally {
      createSpy.mockRestore();
    }
  });
});

describe('Options UI — Enable All Icons / Disable All button & live SVG preview', () => {
  const pack = loadRealIconsPack();

  beforeEach(() => {
    resetDom();
  });

  afterEach(() => {
    resetDom();
    vi.resetModules();
    delete (globalThis as Record<string, unknown>).chrome;
  });

  it('starts enabled-all by default (7/7), disables cleanly on #disable-all-icons-btn, and re-enables all 7 platforms on #enable-all-icons-btn', async () => {
    const html = fs
      .readFileSync(OPTIONS_HTML_PATH, 'utf8')
      .replace(/<link\b[^>]*rel=["']stylesheet["'][^>]*>/gi, '')
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
    document.documentElement.innerHTML = html;

    let storedSettings: ExtensionSettings = createDefaultSettings();
    const sentMessages: Array<Record<string, unknown>> = [];

    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        id: 'test-options-ext',
        getURL: (p: string) => `chrome-extension://test-options-ext/${p}`,
        sendMessage: (
          msg: Record<string, unknown>,
          cb?: (res: unknown) => void,
        ) => {
          sentMessages.push(msg);
          let response: unknown = { ok: true };
          if (msg.type === 'GET_SETTINGS') {
            response = { ok: true, settings: storedSettings };
          } else if (msg.type === 'GET_ADAPTERS') {
            response = { ok: true, adapters: [] };
          } else if (msg.type === 'GET_FILE_ICONS_PACK') {
            response = { ok: true, pack };
          } else if (msg.type === 'UPDATE_SETTINGS') {
            storedSettings = migrateSettings({
              ...storedSettings,
              ...(msg.patch as Partial<ExtensionSettings>),
            });
            response = { ok: true, settings: storedSettings };
          } else if (msg.type === 'UPSERT_SITE_RULE') {
            const host = String(msg.hostname ?? '');
            const prevHost =
              typeof msg.previousHostname === 'string'
                ? msg.previousHostname
                : undefined;
            const nextRules = { ...storedSettings.siteRules };
            if (prevHost && prevHost !== host) {
              delete nextRules[prevHost];
            }
            nextRules[host] = msg.rule as ExtensionSettings['siteRules'][string];
            storedSettings = migrateSettings({
              ...storedSettings,
              siteRules: nextRules,
            });
            response = { ok: true, hostname: host, settings: storedSettings };
          } else if (msg.type === 'REMOVE_SITE_RULE') {
            const host = String(msg.hostname ?? '');
            const nextRules = { ...storedSettings.siteRules };
            delete nextRules[host];
            storedSettings = migrateSettings({
              ...storedSettings,
              siteRules: nextRules,
            });
            response = { ok: true, hostname: host, settings: storedSettings };
          }
          if (cb) cb(response);
          return Promise.resolve(response);
        },
        onMessage: { addListener: () => {}, removeListener: () => {} },
      },
      storage: {
        local: {
          get: (_k: unknown, cb?: (r: unknown) => void) => {
            const out = { catppuccin_settings: storedSettings };
            if (cb) cb(out);
            return Promise.resolve(out);
          },
          set: (_items: unknown, cb?: () => void) => {
            if (cb) cb();
            return Promise.resolve();
          },
        },
        onChanged: { addListener: () => {}, removeListener: () => {} },
      },
    };

    await import('../src/ui/options/options');
    document.dispatchEvent(new Event('DOMContentLoaded'));
    await new Promise((r) => setTimeout(r, 40));

    const enableBtn = document.getElementById('enable-all-icons-btn') as HTMLButtonElement;
    const disableBtn = document.getElementById('disable-all-icons-btn') as HTMLButtonElement;
    const masterToggle = document.getElementById('opt-icons-enabled') as HTMLInputElement;
    const previewImgs = document.querySelectorAll('#icons-preview-grid img.icon-preview-img');

    // Default state: enabled-all across all 7 platforms!
    expect(enableBtn).not.toBeNull();
    expect(disableBtn).not.toBeNull();
    expect(masterToggle.checked).toBe(true);
    expect(enableBtn.disabled).toBe(true);
    expect(disableBtn.disabled).toBe(false);
    expect(previewImgs.length).toBe(10);
    for (const img of Array.from(previewImgs)) {
      const src = img.getAttribute('src') ?? '';
      expect(src.startsWith('data:image/svg+xml,')).toBe(true);
      expect(src).not.toContain('var(--vscode-ctp-');
    }
    const initialProviders = document.querySelectorAll<HTMLInputElement>(
      '#icons-providers-grid input[type="checkbox"]',
    );
    expect(initialProviders).toHaveLength(7);
    expect(Array.from(initialProviders).every((el) => el.checked)).toBe(true);

    // Click "Disable all"
    disableBtn.click();
    await new Promise((r) => setTimeout(r, 40));

    expect(storedSettings.fileExplorerIcons.enabled).toBe(false);
    expect(countEnabledFileExplorerProviders(storedSettings.fileExplorerIcons)).toBe(0);
    expect(masterToggle.checked).toBe(false);
    expect(enableBtn.disabled).toBe(false);
    expect(disableBtn.disabled).toBe(true);

    // Click "Enable all" to turn everything back on in one click
    enableBtn.click();
    await new Promise((r) => setTimeout(r, 40));

    expect(storedSettings.fileExplorerIcons.enabled).toBe(true);
    expect(countEnabledFileExplorerProviders(storedSettings.fileExplorerIcons)).toBe(7);
    expect(masterToggle.checked).toBe(true);
    expect(enableBtn.disabled).toBe(true);
    expect(disableBtn.disabled).toBe(false);
    const reenabledProviders = document.querySelectorAll<HTMLInputElement>(
      '#icons-providers-grid input[type="checkbox"]',
    );
    expect(reenabledProviders).toHaveLength(7);
    expect(Array.from(reenabledProviders).every((el) => el.checked)).toBe(true);
    expect(
      sentMessages.some((m) => m.type === 'UPDATE_SETTINGS'),
    ).toBe(true);

    // Verify all 4 redesigned tabs & controls (Theme, Websites, File Icons, Advanced)
    for (const tabId of ['tab-theme', 'tab-websites', 'tab-icons', 'tab-advanced']) {
      expect(document.getElementById(tabId), `Missing nav tab #${tabId}`).not.toBeNull();
    }

    // Theme: Match system appearance reveals Light/Dark flavor rows; OLED/scrollbars/selection present
    const autoSys = document.getElementById('opt-auto-system') as HTMLInputElement;
    const rowLight = document.getElementById('row-light-flavor')!;
    const rowDark = document.getElementById('row-dark-flavor')!;
    expect(rowLight.hidden).toBe(true);
    expect(rowDark.hidden).toBe(true);
    autoSys.checked = true;
    autoSys.dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 20));
    expect(storedSettings.autoSystemTheme).toBe(true);
    expect(rowLight.hidden).toBe(false);
    expect(rowDark.hidden).toBe(false);
    expect(document.getElementById('opt-oled-crust')).not.toBeNull();
    expect(document.getElementById('opt-custom-scrollbars')).not.toBeNull();
    expect(document.getElementById('opt-custom-selection')).not.toBeNull();

    // Websites: custom rule editor opens & saves custom CSS rule cleanly
    const addRuleBtn = document.getElementById('add-rule-btn') as HTMLButtonElement;
    const ruleForm = document.getElementById('rule-editor-form') as HTMLFormElement;
    expect(ruleForm.hidden).toBe(true);
    addRuleBtn.click();
    expect(ruleForm.hidden).toBe(false);
    (document.getElementById('rule-hostname') as HTMLInputElement).value = 'example.org';
    (document.getElementById('rule-custom-css') as HTMLTextAreaElement).value = 'body{color:var(--ctp-text)}';
    ruleForm.dispatchEvent(new Event('submit', { cancelable: true }));
    await new Promise((r) => setTimeout(r, 20));
    expect(storedSettings.siteRules['example.org']?.customCss).toBe('body{color:var(--ctp-text)}');

    // File Icons: specificFolders, monochrome, and custom self-hosted domain form
    const monoToggle = document.getElementById('opt-icons-monochrome') as HTMLInputElement;
    monoToggle.checked = true;
    monoToggle.dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 20));
    expect(storedSettings.fileExplorerIcons.monochrome).toBe(true);

    const domainInput = document.getElementById('icons-custom-domain-input') as HTMLInputElement;
    domainInput.value = 'git.internal.dev';
    document.getElementById('icons-custom-domain-form')!.dispatchEvent(
      new Event('submit', { cancelable: true }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(storedSettings.fileExplorerIcons.customDomains).toContain('git.internal.dev');

    // Websites: in-place 130-site filtering preserves exact DOM row instances (0 destroy/recreate churn)
    const searchInput = document.getElementById('adapter-search') as HTMLInputElement;
    const grid = document.getElementById('adapters-grid')!;
    const rowsBefore = Array.from(grid.querySelectorAll<HTMLElement>('.website-row'));
    expect(rowsBefore.length).toBeGreaterThanOrEqual(129);
    const firstRowRef = rowsBefore[0]!;
    searchInput.value = 'github';
    searchInput.dispatchEvent(new Event('input'));
    const rowsAfter = Array.from(grid.querySelectorAll<HTMLElement>('.website-row'));
    expect(rowsAfter.length).toBe(rowsBefore.length);
    expect(rowsAfter[0]).toBe(firstRowRef);
    const visibleAfterFilter = rowsAfter.filter((r) => !r.hidden);
    expect(visibleAfterFilter.length).toBeGreaterThan(0);
    expect(visibleAfterFilter.length).toBeLessThan(10);
    searchInput.value = '';
    searchInput.dispatchEvent(new Event('input'));
    expect(rowsAfter.every((r) => !r.hidden)).toBe(true);

    // Advanced: Other websites toggles + Export/Import/Reset controls present
    for (const id of [
      'opt-adaptive-fallback',
      'opt-contrast-boost',
      'opt-preserve-media',
      'export-copy-btn',
      'export-download-btn',
      'import-file-input',
      'import-toggle-paste-btn',
      'reset-defaults-btn',
    ]) {
      expect(document.getElementById(id), `Missing Advanced control #${id}`).not.toBeNull();
    }
  });

  it('ignores unrelated DOM mutations outside GitHub file trees (0 spurious rescans)', async () => {
    resetDom();
    document.body.innerHTML = `
      <div id="diff_file_tree">
        <ul aria-label="File Tree">
          <li>
            <div class="PRIVATE_TreeView-item-content">
              <span class="PRIVATE_TreeView-item-visual"><svg class="octicon octicon-file"></svg></span>
              <span class="PRIVATE_TreeView-item-content-text">index.ts</span>
            </div>
          </li>
        </ul>
      </div>
      <div id="discussion-comments" class="comment-body">Initial comment</div>
    `;

    let rafCount = 0;
    const origRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafCount++;
      return origRaf ? origRaf(cb) : 1;
    }) as typeof window.requestAnimationFrame;

    const pack = loadRealIconsPack();
    const engine = new FileExplorerIconsEngine({
      doc: document,
      win: window,
      fetchPackFn: async () => ({ ok: true, pack }),
    });
    engine.sync({
      provider: 'github',
      flavor: 'mocha',
      specificFolders: true,
      monochrome: false,
    });
    await engine.flushPending();
    expect(engine.getStyledCount()).toBe(1);

    rafCount = 0;
    const comment = document.getElementById('discussion-comments')!;
    comment.classList.add('is-hovered');
    comment.textContent = 'Edited comment outside file tree';
    await new Promise((r) => setTimeout(r, 15));
    expect(rafCount).toBe(0);

    engine.teardown();
    window.requestAnimationFrame = origRaf;
  });

  it('mounts file-icons.js runtime bridge idempotently on repeated scripting.executeScript calls', async () => {
    resetDom();
    document.body.innerHTML = `
      <div class="react-directory-filename-column">
        <svg class="octicon-file"></svg>
        <div class="react-directory-filename-cell"><a>index.ts</a></div>
      </div>
    `;
    const pack = loadRealIconsPack();
    const settings = createDefaultSettings();
    const loadSpy = vi.fn(async () => settings);

    const first = mountFileIconsRuntime({
      doc: document,
      win: window,
      hostname: 'github.com',
      loadSettingsFn: loadSpy,
      subscribeSettingsFn: () => () => {},
      fetchFileIconsPackFn: async () => ({ ok: true, pack }),
      disableObserver: true,
      disableMediaWatcher: true,
    });
    expect(first).not.toBeNull();
    await first!.start();
    await first!.flushPending();
    expect(first!.getStyledCount()).toBe(1);

    // Re-mounting (simulating scripting.executeScript on an already-open tab) returns the exact same bridge
    const second = mountFileIconsRuntime({
      doc: document,
      win: window,
      hostname: 'github.com',
      loadSettingsFn: loadSpy,
      subscribeSettingsFn: () => () => {},
      fetchFileIconsPackFn: async () => ({ ok: true, pack }),
      disableObserver: true,
      disableMediaWatcher: true,
    });
    expect(second).toBe(first);
    expect(document.querySelectorAll(`#${FILE_ICONS_STYLE_ID}`)).toHaveLength(1);

    first!.destroy();
    expect(
      (window as unknown as Record<string, unknown>)[FILE_ICONS_RUNTIME_KEY],
    ).toBeUndefined();
  });

  it('recovers FileExplorerIconsEngine MutationObserver after GitHub Turbo <body> swap, honors siteRule.mode="off", and survives CSP IPC rejection', async () => {
    resetDom();
    document.body.innerHTML = `<div id="profile-page">Profile view</div>`;
    const pack = loadRealIconsPack();

    const engine = new FileExplorerIconsEngine({
      doc: document,
      win: window,
      fetchPackFn: async () => ({ ok: true, pack }),
    });
    engine.sync({
      provider: 'github',
      flavor: 'mocha',
      specificFolders: true,
      monochrome: false,
    });
    await engine.flushPending();
    expect(engine.getStyledCount()).toBe(0);

    // Simulate GitHub Turbo replacing <body> wholesale (Profile -> Repo page)
    const newBody = document.createElement('body');
    newBody.innerHTML = `
      <div id="repo-tree">
        <div class="react-directory-filename-column">
          <svg class="octicon-file"></svg>
          <div class="react-directory-filename-cell"><a>Cargo.toml</a></div>
        </div>
      </div>
    `;
    document.documentElement.replaceChild(newBody, document.body);
    engine.ensureIntact();
    engine.rescanSync();
    expect(engine.getStyledCount()).toBe(1);

    // Dynamic expansion on the NEW <body> must still be observed by the re-attached MutationObserver!
    const extraRow = document.createElement('div');
    extraRow.className = 'react-directory-filename-column';
    extraRow.innerHTML =
      '<svg class="octicon-file"></svg><div class="react-directory-filename-cell"><a>main.rs</a></div>';
    document.getElementById('repo-tree')!.appendChild(extraRow);
    await new Promise((r) => setTimeout(r, 35));
    expect(engine.getStyledCount()).toBe(2);
    engine.teardown();

    // file-icons-entry.ts honors siteRule.mode === 'off'
    resetDom();
    document.body.innerHTML = `
      <div class="react-directory-filename-column">
        <svg class="octicon-file"></svg>
        <div class="react-directory-filename-cell"><a>index.ts</a></div>
      </div>
    `;
    const modeOffSettings: ExtensionSettings = {
      ...createDefaultSettings(),
      siteRules: {
        'github.com': {
          hostname: 'github.com',
          enabled: true,
          mode: 'off',
        },
      },
    };
    const runtime = new FileIconsRuntimeController({
      doc: document,
      win: window,
      hostname: 'github.com',
      loadSettingsFn: async () => modeOffSettings,
      subscribeSettingsFn: () => () => {},
      fetchFileIconsPackFn: async () => ({ ok: true, pack }),
      disableObserver: true,
      disableMediaWatcher: true,
    });
    await runtime.start();
    expect(runtime.getActiveProvider()).toBeNull();
    expect(runtime.getStyledCount()).toBe(0);
    runtime.destroy();

    // standaloneFallbackQueue survives CSP IPC rejection without poisoning subsequent updates
    resetDom();
    document.body.innerHTML = `
      <div class="react-directory-filename-column">
        <svg class="octicon-file"></svg>
        <div class="react-directory-filename-cell"><a>index.ts</a></div>
      </div>
    `;
    const origCreateElement = document.createElement.bind(document);
    const createSpy = vi
      .spyOn(document, 'createElement')
      .mockImplementation(((tagName: string, options?: ElementCreationOptions) => {
        const el = origCreateElement(tagName, options);
        if (tagName.toLowerCase() === 'style') {
          Object.defineProperty(el, 'sheet', {
            configurable: true,
            get: () => null,
          });
        }
        return el;
      }) as typeof document.createElement);

    const g = globalThis as unknown as {
      chrome?: {
        runtime?: {
          id?: string;
          sendMessage: (msg: unknown) => Promise<unknown>;
        };
      };
    };
    const prevChrome = g.chrome;
    let insertAttempt = 0;
    const sendMessageSpy = vi.fn(async (rawMsg: unknown) => {
      const msg = rawMsg as { type?: string } | null | undefined;
      if (msg?.type === 'INSERT_CSS_FALLBACK') {
        insertAttempt++;
        if (insertAttempt === 1) {
          throw new Error('Simulated CSP IPC transport failure');
        }
        return { ok: true };
      }
      return { ok: true };
    });
    g.chrome = {
      runtime: {
        id: 'test-ext-id',
        sendMessage: sendMessageSpy,
      },
    };

    try {
      const cspRuntime = new FileIconsRuntimeController({
        doc: document,
        win: window,
        hostname: 'github.com',
        loadSettingsFn: async () => createDefaultSettings(),
        subscribeSettingsFn: () => () => {},
        fetchFileIconsPackFn: async () => ({ ok: true, pack }),
        disableObserver: true,
        disableMediaWatcher: true,
      });
      await cspRuntime.start();
      await new Promise((r) => setTimeout(r, 20));
      expect(cspRuntime.isUsingCspFallback()).toBe(true);
      expect(insertAttempt).toBe(1);

      // Subsequent flavor switch must still run through the queue (not poisoned by rejection #1)
      cspRuntime.syncFromSettings({ ...createDefaultSettings(), flavor: 'latte' }, false);
      await new Promise((r) => setTimeout(r, 20));
      expect(insertAttempt).toBeGreaterThanOrEqual(2);
      cspRuntime.destroy();
    } finally {
      createSpy.mockRestore();
      if (prevChrome === undefined) {
        delete g.chrome;
      } else {
        g.chrome = prevChrome;
      }
    }
  });

  it('runs 0 querySelectorAll calls inside MutationObserver microtasks and deduplicates file-icons-entry lifecycle when content.js is active', async () => {
    resetDom();
    document.body.innerHTML = `
      <div id="repo-root">
        <div class="react-directory-filename-column">
          <svg class="octicon-file"></svg>
          <div class="react-directory-filename-cell"><a>README.md</a></div>
        </div>
      </div>
    `;
    const pack = loadRealIconsPack();

    // Hold requestAnimationFrame so we measure strictly inside the MutationObserver microtask!
    const queuedRafs: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      queuedRafs.push(cb);
      return queuedRafs.length;
    });

    const engine = new FileExplorerIconsEngine({
      doc: document,
      win: window,
      fetchPackFn: async () => ({ ok: true, pack }),
    });
    engine.sync({
      provider: 'github',
      flavor: 'mocha',
      specificFolders: true,
      monochrome: false,
    });
    await engine.flushPending();
    expect(engine.getStyledCount()).toBe(1);

    const qsaSpy = vi.spyOn(Element.prototype, 'querySelectorAll');
    const docQsaSpy = vi.spyOn(document, 'querySelectorAll');

    // Append 10 unrelated nodes + 1 file row -> MutationObserver microtask MUST run 0 querySelectorAll!
    for (let i = 0; i < 10; i++) {
      const noise = document.createElement('div');
      noise.className = 'comment-body';
      noise.textContent = `Comment ${i}`;
      document.body.appendChild(noise);
    }
    const newRow = document.createElement('div');
    newRow.className = 'react-directory-filename-column';
    newRow.innerHTML =
      '<svg class="octicon-file"></svg><div class="react-directory-filename-cell"><a>Cargo.toml</a></div>';
    document.getElementById('repo-root')!.appendChild(newRow);

    // Flush MutationObserver delivery BEFORE rAF runs (works across happy-dom v17 & v20)
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 15));
    expect(qsaSpy).not.toHaveBeenCalled();
    expect(docQsaSpy).not.toHaveBeenCalled();
    expect(queuedRafs.length).toBeGreaterThan(0);

    // Now fire the single coalesced rAF -> new file row gets themed cleanly
    while (queuedRafs.length > 0) {
      queuedRafs.shift()?.(performance.now());
    }
    expect(engine.getStyledCount()).toBe(2);

    qsaSpy.mockRestore();
    docQsaSpy.mockRestore();
    rafSpy.mockRestore();
    engine.teardown();

    // Lifecycle dedup: when content.js marks CONTENT_SETTINGS_ACTIVE_KEY & CONTENT_OBSERVERS_ACTIVE_KEY,
    // FileIconsRuntimeController skips duplicate subscribeSettings & turbo/pageshow rescans
    resetDom();
    const bag = window as unknown as Record<string, unknown>;
    bag[CONTENT_SETTINGS_ACTIVE_KEY] = true;
    bag[CONTENT_OBSERVERS_ACTIVE_KEY] = true;
    const settingsCallbacks: Array<(s: ExtensionSettings) => void> = [];
    try {
      const ctrl = new FileIconsRuntimeController({
        doc: document,
        win: window,
        hostname: 'github.com',
        loadSettingsFn: async () => createDefaultSettings(),
        subscribeSettingsFn: (cb) => {
          settingsCallbacks.push(cb);
          return () => {
            const idx = settingsCallbacks.indexOf(cb);
            if (idx >= 0) settingsCallbacks.splice(idx, 1);
          };
        },
        fetchFileIconsPackFn: async () => ({ ok: true, pack }),
        disableObserver: true,
        disableMediaWatcher: true,
      });
      await ctrl.start();
      const syncSpy = vi.spyOn(ctrl, 'syncFromSettings');
      const rescanSpy = vi.spyOn(ctrl.getEngine(), 'rescanSync');

      // Duplicate storage callback & turbo:load must be no-ops while content.js owns lifecycle
      for (const cb of settingsCallbacks) {
        cb({ ...createDefaultSettings(), flavor: 'latte' });
      }
      document.dispatchEvent(new Event('turbo:load'));
      expect(syncSpy).not.toHaveBeenCalled();
      expect(rescanSpy).not.toHaveBeenCalled();

      ctrl.destroy();
    } finally {
      delete bag[CONTENT_SETTINGS_ACTIVE_KEY];
      delete bag[CONTENT_OBSERVERS_ACTIVE_KEY];
    }
  });

  it('clears orphaned sheet.insertRule() CSSOM rules via cssomDirty when a full flush returns to pre-insertRule textContent', () => {
    resetDom();
    const mgr = new FileIconsStyleSheetManager(document);

    // 1. Initial mount with platform rule + rule A
    mgr.setPlatformCss('.ctp-base{display:inline-block;}');
    mgr.setIconRule('a', '[data-catppuccin-file-explorer-icons="a"]{color:red;}');
    mgr.flush();

    const styleEl = mgr.getStyleElement()!;
    expect(styleEl).not.toBeNull();
    const initialText = styleEl.textContent;
    expect(styleEl.sheet?.cssRules.length).toBe(2);

    // 2. Incrementally append rule B via sheet.insertRule() (mutates CSSOM without touching styleEl.textContent)
    mgr.setIconRule('b', '[data-catppuccin-file-explorer-icons="b"]{color:blue;}');
    mgr.applyPendingRules(['[data-catppuccin-file-explorer-icons="b"]{color:blue;}'], false);
    expect(styleEl.textContent).toBe(initialText);
    expect(styleEl.sheet?.cssRules.length).toBe(3);

    // 3. Full rebuild returning to the EXACT pre-insertRule CSS (only platform + rule A)
    // cssomDirty MUST force reassigning styleEl.textContent so orphaned rule B is removed from styleEl.sheet!
    mgr.clearIconRules();
    mgr.setIconRule('a', '[data-catppuccin-file-explorer-icons="a"]{color:red;}');
    mgr.flush();

    expect(styleEl.textContent).toBe(initialText);
    expect(styleEl.sheet?.cssRules.length).toBe(2);
    const liveCssTexts = Array.from(styleEl.sheet?.cssRules ?? []).map((r) => r.cssText);
    expect(liveCssTexts.some((t) => t.includes('="b"'))).toBe(false);

    mgr.teardown();
  });

  it('passes dynamic custom-domain Bitbucket [data-qa="bk-file__header"] mutations through the microtask hint filter and avoids duplicate matchMedia listeners when content.js owns observers (Round 10)', async () => {
    // 1. Custom self-hosted domain wrapping a Bitbucket [data-qa="bk-file__header"] element (no <table>/<tr>/GitHub classes)
    resetDom();
    document.body.innerHTML = `<main id="bb-root"></main>`;

    const queuedRafs: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      queuedRafs.push(cb);
      return queuedRafs.length;
    });

    const engine = new FileExplorerIconsEngine({
      doc: document,
      win: window,
      fetchPackFn: async () => ({ ok: true, pack }),
    });
    engine.sync({
      provider: 'custom',
      flavor: 'mocha',
      specificFolders: true,
      monochrome: false,
    });
    await engine.flushPending();
    expect(engine.getStyledCount()).toBe(0);

    // Dynamically append a Bitbucket file header wrapped inside a plain <section> container
    const wrapper = document.createElement('section');
    wrapper.innerHTML = `
      <div data-qa="bk-file__header">
        <div><svg viewBox="0 0 16 16"></svg></div>
        <span>Cargo.toml</span>
        <div><button type="button" aria-label="Copy File Path"></button></div>
      </div>
    `;
    document.getElementById('bb-root')!.appendChild(wrapper);

    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 15));
    // Bounded data-qa subtree fallback MUST schedule a coalesced rAF rescan!
    expect(queuedRafs.length).toBeGreaterThan(0);
    while (queuedRafs.length > 0) {
      queuedRafs.shift()?.(performance.now());
    }
    expect(engine.getStyledCount()).toBeGreaterThan(0);
    expect(wrapper.querySelector(`[${FILE_ICONS_ATTR}]`)).not.toBeNull();

    rafSpy.mockRestore();
    engine.teardown();

    // 2. When content.js owns observers (CONTENT_OBSERVERS_ACTIVE_KEY = true),
    //    FileIconsRuntimeController MUST attach 0 duplicate matchMedia listeners!
    resetDom();
    const bag = window as unknown as Record<string, unknown>;
    bag[CONTENT_SETTINGS_ACTIVE_KEY] = true;
    bag[CONTENT_OBSERVERS_ACTIVE_KEY] = true;
    const mqlAddSpy = vi.fn();
    const mqlRemoveSpy = vi.fn();
    const matchMediaSpy = vi.spyOn(window, 'matchMedia').mockReturnValue({
      matches: true,
      media: '(prefers-color-scheme: dark)',
      onchange: null,
      addEventListener: mqlAddSpy,
      removeEventListener: mqlRemoveSpy,
      addListener: mqlAddSpy,
      removeListener: mqlRemoveSpy,
      dispatchEvent: () => true,
    } as unknown as MediaQueryList);

    try {
      const ctrl = new FileIconsRuntimeController({
        doc: document,
        win: window,
        hostname: 'github.com',
        loadSettingsFn: async () => createDefaultSettings(),
        subscribeSettingsFn: () => () => {},
        fetchFileIconsPackFn: async () => ({ ok: true, pack }),
        disableObserver: true,
        // Notice: disableMediaWatcher is intentionally FALSE to test the production delegation guard!
        disableMediaWatcher: false,
      });
      await ctrl.start();
      expect(mqlAddSpy).not.toHaveBeenCalled();
      ctrl.destroy();
    } finally {
      matchMediaSpy.mockRestore();
      delete bag[CONTENT_SETTINGS_ACTIVE_KEY];
      delete bag[CONTENT_OBSERVERS_ACTIVE_KEY];
    }
  });

  it('incrementally scans dynamically mounted containers and expanded subfolders via live MutationObserver across all 7 fixed provider specs (Round 13 P1 #3)', async () => {
    interface ProviderMutationCase {
      readonly label: string;
      readonly provider: FileExplorerProviderId;
      readonly initialHtml: string;
      readonly mountTargetId: string;
      readonly appendedHtml: string;
      readonly expectedRowSelector: string;
    }

    const cases: readonly ProviderMutationCase[] = [
      {
        label: 'github file-tree subfolder expansion',
        provider: 'github',
        initialHtml: '<file-tree><div id="mount-target"></div></file-tree>',
        mountTargetId: 'mount-target',
        appendedHtml:
          '<ul><li class="ActionList-content"><span class="ActionList-item-visual--leading"><svg viewBox="0 0 16 16"></svg></span><span class="ActionList-item-label">index.ts</span></li></ul>',
        expectedRowSelector: '.ActionList-content',
      },
      {
        label: 'gitlab sibling heading dynamic mount',
        provider: 'gitlab',
        initialHtml: '<div id="mount-target"><div class="tree-ref-container"></div></div>',
        mountTargetId: 'mount-target',
        appendedHtml:
          '<div><h1 data-testid="repository-heading"><span><svg viewBox="0 0 16 16"></svg></span><span>package.json</span></h1></div>',
        expectedRowSelector: '[data-testid="repository-heading"]',
      },
      {
        label: 'gitlab .diff-tree-list subfolder expansion',
        provider: 'gitlab',
        initialHtml: '<div class="diff-tree-list"><div id="mount-target"></div></div>',
        mountTargetId: 'mount-target',
        appendedHtml:
          '<div class="subtree-wrap"><div class="file-row"><span class="file-row-name"><svg viewBox="0 0 16 16"></svg>Cargo.toml</span></div></div>',
        expectedRowSelector: '.file-row',
      },
      {
        label: 'gitea .view-file-tree-items subfolder expansion',
        provider: 'gitea',
        initialHtml: '<div class="view-file-tree-items"><div id="mount-target"></div></div>',
        mountTargetId: 'mount-target',
        appendedHtml:
          '<div class="sub-items"><div class="tree-item"><div class="item-content"><svg class="svg" viewBox="0 0 16 16"></svg><span class="gt-ellipsis">main.go</span></div></div></div>',
        expectedRowSelector: '.tree-item',
      },
      {
        label: 'gitea .diff-file-tree-items subfolder expansion',
        provider: 'gitea',
        initialHtml: '<div class="diff-file-tree-items"><div id="mount-target"></div></div>',
        mountTargetId: 'mount-target',
        appendedHtml:
          '<div class="sub-items"><div class="item-file"><svg class="octicon-file" viewBox="0 0 16 16"></svg><span class="gt-ellipsis">README.md</span></div></div>',
        expectedRowSelector: '.item-file',
      },
      {
        label: 'forgejo .diff-file-tree-items subfolder expansion',
        provider: 'forgejo',
        initialHtml: '<div class="diff-file-tree-items"><div id="mount-target"></div></div>',
        mountTargetId: 'mount-target',
        appendedHtml:
          '<div class="sub-items"><div class="item-directory"><svg class="octicon-file-directory-fill" viewBox="0 0 16 16"></svg><span class="gt-ellipsis">src</span></div></div>',
        expectedRowSelector: '.item-directory',
      },
      {
        label: 'sourcehut .tree-list dynamic folder rows',
        provider: 'sourcehut',
        initialHtml: '<div class="tree-list"><div id="mount-target"></div></div>',
        mountTargetId: 'mount-target',
        appendedHtml:
          '<div class="rows-wrap"><div class="name blob"><a href="/Makefile">Makefile</a></div></div>',
        expectedRowSelector: '.name',
      },
    ];

    for (const c of cases) {
      resetDom();
      document.body.innerHTML = c.initialHtml;

      const queuedRafs: FrameRequestCallback[] = [];
      const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
        queuedRafs.push(cb);
        return queuedRafs.length;
      });

      const engine = new FileExplorerIconsEngine({
        doc: document,
        win: window,
        fetchPackFn: async () => ({ ok: true, pack }),
      });

      try {
        engine.sync({
          provider: c.provider,
          flavor: 'mocha',
          specificFolders: true,
          monochrome: false,
        });
        await engine.flushPending();
        expect(engine.getStyledCount(), `${c.label}: initial 0 rows`).toBe(0);

        const tpl = document.createElement('template');
        tpl.innerHTML = c.appendedHtml.trim();
        const appendedNode = tpl.content.firstElementChild!;
        document.getElementById(c.mountTargetId)!.appendChild(appendedNode);

        // Allow happy-dom MutationObserver callback to enqueue dirtyRoots & requestAnimationFrame
        await Promise.resolve();
        await new Promise((r) => setTimeout(r, 20));
        expect(
          queuedRafs.length,
          `${c.label}: MutationObserver must schedule coalesced rAF rescan`,
        ).toBeGreaterThan(0);

        while (queuedRafs.length > 0) {
          queuedRafs.shift()?.(performance.now());
        }

        const matchedRow = document.querySelector(c.expectedRowSelector);
        expect(matchedRow, `${c.label}: row mounted`).not.toBeNull();
        expect(
          matchedRow?.getAttribute(FILE_ICONS_ATTR),
          `${c.label}: row must be stamped with ${FILE_ICONS_ATTR}`,
        ).toBeTruthy();
        expect(engine.getStyledCount(), `${c.label}: styled count >= 1`).toBeGreaterThanOrEqual(1);
      } finally {
        rafSpy.mockRestore();
        engine.teardown();
      }
    }
  });

  it('bounds dirtyRows/dirtyRoots at MAX_DIRTY_TARGETS (256) on paused-rAF backgrounded tabs, promotes to needsFullScan, and stamps all rows on resume (Round 14 #3)', async () => {
    expect(MAX_DIRTY_TARGETS).toBe(256);
    resetDom();
    document.body.innerHTML = '<ul aria-label="Files" id="bg-files-tree"></ul>';

    const queuedRafs: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      queuedRafs.push(cb);
      return queuedRafs.length;
    });

    const engine = new FileExplorerIconsEngine({
      doc: document,
      win: window,
      fetchPackFn: async () => ({ ok: true, pack }),
    });

    try {
      engine.sync({
        provider: 'github',
        flavor: 'mocha',
        specificFolders: true,
        monochrome: false,
      });
      await engine.flushPending();
      expect(engine.getStyledCount()).toBe(0);

      // Simulate a backgrounded tab (rAF paused — never invoked during the stream)
      // appending 320 file rows (> MAX_DIRTY_TARGETS = 256) across multiple batches.
      const tree = document.getElementById('bg-files-tree')!;
      const totalRows = 320;
      for (let i = 0; i < totalRows; i++) {
        const li = document.createElement('li');
        li.className = 'PRIVATE_TreeView-item-content';
        li.innerHTML = `<div class="PRIVATE_TreeView-item-visual"><svg viewBox="0 0 16 16"></svg></div><span class="PRIVATE_TreeView-item-content-text"><span>file-${i}.ts</span></span>`;
        tree.appendChild(li);
      }

      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 25));

      // Verify dirtyRows + dirtyRoots were cleared on promotion to needsFullScan (0 retained DOM nodes!)
      const internal = engine as unknown as {
        dirtyRows: Set<Element>;
        dirtyRoots: Set<Element>;
        needsFullScan: boolean;
      };
      expect(internal.needsFullScan).toBe(true);
      expect(internal.dirtyRows.size + internal.dirtyRoots.size).toBe(0);

      // Additional mutations while needsFullScan=true must NOT re-populate dirtyRows/dirtyRoots
      const extra = document.createElement('li');
      extra.className = 'PRIVATE_TreeView-item-content';
      extra.innerHTML = `<div class="PRIVATE_TreeView-item-visual"><svg viewBox="0 0 16 16"></svg></div><span class="PRIVATE_TreeView-item-content-text"><span>extra.rs</span></span>`;
      tree.appendChild(extra);
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 20));
      expect(internal.dirtyRows.size + internal.dirtyRoots.size).toBe(0);

      // Resume rAF (user returns to foreground tab) -> ALL 321 rows receive file icons!
      expect(queuedRafs.length).toBeGreaterThan(0);
      while (queuedRafs.length > 0) {
        queuedRafs.shift()?.(performance.now());
      }
      expect(engine.getStyledCount()).toBe(totalRows + 1);
      expect(extra.getAttribute(FILE_ICONS_ATTR)).toBeTruthy();
    } finally {
      rafSpy.mockRestore();
      engine.teardown();
    }
  });

  it('cleans up stray orphan <style> and [data-catppuccin-file-explorer-icons] row attributes when a fresh FileExplorerIconsEngine runs sync({ provider: null }) (Round 21 #2)', async () => {
    resetDom();
    document.body.innerHTML = `
      <div id="repo-tree">
        <div class="react-directory-filename-column">
          <svg class="octicon-file"></svg>
          <div class="react-directory-filename-cell"><a>index.ts</a></div>
        </div>
      </div>
    `;

    // 1. Orphaned prior instance leaves <style id="ctp-file-icons-style"> + row attributes in DOM
    const oldEngine = new FileExplorerIconsEngine({
      doc: document,
      win: window,
      fetchPackFn: async () => ({ ok: true, pack }),
    });
    oldEngine.sync({
      provider: 'github',
      flavor: 'mocha',
      specificFolders: true,
      monochrome: false,
    });
    await oldEngine.flushPending();
    expect(document.getElementById(FILE_ICONS_STYLE_ID)).not.toBeNull();
    expect(document.querySelectorAll(`[${FILE_ICONS_ATTR}]`)).toHaveLength(1);

    oldEngine.detachAsOrphan();
    // Orphan detach intentionally leaves DOM artifacts intact until replacement takes over
    expect(document.getElementById(FILE_ICONS_STYLE_ID)).not.toBeNull();
    expect(document.querySelectorAll(`[${FILE_ICONS_ATTR}]`)).toHaveLength(1);

    // Fresh replacement engine running sync({ provider: null }) MUST strip BOTH orphan <style> & row attrs!
    const freshEngine1 = new FileExplorerIconsEngine({
      doc: document,
      win: window,
      fetchPackFn: async () => ({ ok: true, pack }),
    });
    freshEngine1.sync({
      provider: null,
      flavor: 'mocha',
      specificFolders: true,
      monochrome: false,
    });
    expect(document.getElementById(FILE_ICONS_STYLE_ID)).toBeNull();
    expect(document.querySelectorAll(`[${FILE_ICONS_ATTR}]`)).toHaveLength(0);

    // 2. Stray row attributes WITHOUT <style id="ctp-file-icons-style"> present MUST also be cleaned!
    const strayRow = document.querySelector('.react-directory-filename-column')!;
    strayRow.setAttribute(FILE_ICONS_ATTR, 'typescript');
    expect(document.getElementById(FILE_ICONS_STYLE_ID)).toBeNull();
    expect(document.querySelectorAll(`[${FILE_ICONS_ATTR}]`)).toHaveLength(1);

    const freshEngine2 = new FileExplorerIconsEngine({
      doc: document,
      win: window,
      fetchPackFn: async () => ({ ok: true, pack }),
    });
    freshEngine2.sync({
      provider: null,
      flavor: 'mocha',
      specificFolders: true,
      monochrome: false,
    });
    expect(document.querySelectorAll(`[${FILE_ICONS_ATTR}]`)).toHaveLength(0);
  });

  it('guards FileIconsRuntimeController.start() and syncFromLoadedSettingsIfUnchanged() against stale-settings overwrites via monotonic syncGeneration (Round 27 #2)', async () => {
    resetDom();
    document.body.innerHTML = `
      <div id="repo-tree">
        <div class="react-directory-filename-column">
          <svg class="octicon-file"></svg>
          <div class="react-directory-filename-cell"><a>index.ts</a></div>
        </div>
      </div>
    `;

    const mochaEnabled = createDefaultSettings();
    const latteDisabled: ExtensionSettings = {
      ...createDefaultSettings(),
      flavor: 'latte',
      fileExplorerIcons: {
        ...createDefaultSettings().fileExplorerIcons,
        enabled: false,
      },
    };
    const latteEnabled: ExtensionSettings = {
      ...createDefaultSettings(),
      flavor: 'latte',
    };

    // 1. start() awaiting slow loadSettingsFn while newer syncFromSettings(latteDisabled) intervenes
    let releaseStartLoad: ((s: ExtensionSettings) => void) | null = null;
    const runtime = new FileIconsRuntimeController({
      doc: document,
      win: window,
      hostname: 'github.com',
      loadSettingsFn: () =>
        new Promise<ExtensionSettings>((resolve) => {
          releaseStartLoad = resolve;
        }),
      subscribeSettingsFn: () => () => {},
      fetchFileIconsPackFn: async () => ({ ok: true, pack }),
      disableObserver: true,
      disableMediaWatcher: true,
    });

    try {
      const startPromise = runtime.start();
      await vi.waitFor(() => {
        expect(releaseStartLoad).not.toBeNull();
      });

      // Intervening newer settings disable file icons while start() is suspended
      runtime.syncFromSettings(latteDisabled, false);
      expect(runtime.getActiveProvider()).toBeNull();

      // Stale mochaEnabled resolves -> monotonic syncGeneration MUST skip it!
      (releaseStartLoad as ((s: ExtensionSettings) => void) | null)?.(mochaEnabled);
      await startPromise;
      expect(runtime.getActiveProvider()).toBeNull();
      expect(runtime.getStyledCount()).toBe(0);

      // 2. syncFromLoadedSettingsIfUnchanged() aborts if syncFromSettings() intervenes mid-await
      let releaseReinjectLoad: ((s: ExtensionSettings) => void) | null = null;
      const reinjectPromise = runtime.syncFromLoadedSettingsIfUnchanged(
        () =>
          new Promise<ExtensionSettings>((resolve) => {
            releaseReinjectLoad = resolve;
          }),
        false,
      );
      await vi.waitFor(() => {
        expect(releaseReinjectLoad).not.toBeNull();
      });

      // Intervening sync keeps icons disabled
      runtime.syncFromSettings(latteDisabled, false);
      (releaseReinjectLoad as ((s: ExtensionSettings) => void) | null)?.(mochaEnabled);
      expect(await reinjectPromise).toBe(false);
      expect(runtime.getActiveProvider()).toBeNull();

      // 3. When no newer sync intervenes, syncFromLoadedSettingsIfUnchanged() applies cleanly and returns true
      const applied = await runtime.syncFromLoadedSettingsIfUnchanged(
        async () => latteEnabled,
        false,
      );
      expect(applied).toBe(true);
      expect(runtime.getActiveProvider()).toBe('github');
    } finally {
      runtime.destroy();
    }
  });

  it('reuses existing #ctp-file-icons-style when tagName is lowercase (application/xhtml+xml) (Round 29 #5)', () => {
    resetDom();
    const existing = document.createElement('style');
    existing.id = FILE_ICONS_STYLE_ID;
    Object.defineProperty(existing, 'tagName', { configurable: true, value: 'style' });
    document.head.appendChild(existing);

    const mgr = new FileIconsStyleSheetManager(document);
    try {
      mgr.setPlatformCss('svg { color: #cba6f7; }');
      mgr.flush();
      expect(document.querySelectorAll(`#${FILE_ICONS_STYLE_ID}`)).toHaveLength(1);
      expect(document.getElementById(FILE_ICONS_STYLE_ID)).toBe(existing);
      expect(existing.textContent).toBe('svg { color: #cba6f7; }');
    } finally {
      mgr.teardown();
    }
  });

  it('preserves www. in customDomains matching 1:1 with computeFileIconsMatchPatterns while keeping www. stripping for built-in providers (Round 30 #2)', () => {
    const baseConfig = createDefaultFileExplorerIconsConfig();
    const cfgWww = {
      ...baseConfig,
      enabled: true,
      customDomains: ['www.gitea.corp.local'],
    };

    // Custom domain `www.gitea.corp.local` MUST match ONLY itself & its subdomains (never parent/siblings!)
    expect(matchFileExplorerProvider('www.gitea.corp.local', cfgWww)).toBe('custom');
    expect(matchFileExplorerProvider('sub.www.gitea.corp.local', cfgWww)).toBe('custom');
    expect(matchFileExplorerProvider('gitea.corp.local', cfgWww)).toBeNull();
    expect(matchFileExplorerProvider('api.gitea.corp.local', cfgWww)).toBeNull();

    // 1:1 alignment with MV3 script registration match patterns
    const wwwPatterns = computeFileIconsMatchPatterns({
      ...createDefaultSettings(),
      fileExplorerIcons: cfgWww,
    });
    expect(wwwPatterns).toContain('*://www.gitea.corp.local/*');
    expect(wwwPatterns).toContain('*://*.www.gitea.corp.local/*');
    expect(wwwPatterns).not.toContain('*://gitea.corp.local/*');
    expect(wwwPatterns).not.toContain('*://*.gitea.corp.local/*');

    // Bare custom domain `gitea.corp.local` continues matching itself + `www.` + any subdomain
    const cfgBare = {
      ...baseConfig,
      enabled: true,
      customDomains: ['gitea.corp.local'],
    };
    expect(matchFileExplorerProvider('gitea.corp.local', cfgBare)).toBe('custom');
    expect(matchFileExplorerProvider('www.gitea.corp.local', cfgBare)).toBe('custom');
    expect(matchFileExplorerProvider('api.gitea.corp.local', cfgBare)).toBe('custom');

    // Built-in providers still strip `www.` cleanly (e.g. www.github.com -> 'github')
    expect(matchFileExplorerProvider('www.github.com', cfgWww)).toBe('github');
    expect(matchFileExplorerProvider('github.com', cfgWww)).toBe('github');
  });

  it('scopes every custom provider styles rule across all 7 built-in providers and custom with [data-catppuccin-file-explorer-icons] (Round 34 #1)', () => {
    const providers: ReadonlyArray<FileExplorerProviderId | 'custom'> = [
      ...FILE_EXPLORER_PROVIDER_IDS,
      'custom',
    ];
    let checkedRules = 0;

    for (const provider of providers) {
      const sets = getReplacementsForProvider(provider);
      expect(sets.length, `provider ${provider} replacements`).toBeGreaterThan(0);

      for (const set of sets) {
        if (!set.styles) continue;
        // Split each CSS rule block (`selectorList { declarations }`) and verify every comma-separated
        // top-level selector strictly includes `[data-catppuccin-file-explorer-icons]`!
        const ruleBlocks = set.styles.match(/[^{}]+\{[^{}]*\}/g) ?? [];
        expect(ruleBlocks.length, `${provider} (${set.row}) styles should parse into rules`).toBeGreaterThan(0);
        for (const block of ruleBlocks) {
          const selectorList = block.slice(0, block.indexOf('{')).trim();
          // Split selector list on top-level commas (outside parentheses/brackets)
          const selectors: string[] = [];
          let depthParen = 0;
          let depthBracket = 0;
          let start = 0;
          for (let i = 0; i < selectorList.length; i++) {
            const ch = selectorList[i];
            if (ch === '(') depthParen++;
            else if (ch === ')') depthParen--;
            else if (ch === '[') depthBracket++;
            else if (ch === ']') depthBracket--;
            else if (ch === ',' && depthParen === 0 && depthBracket === 0) {
              selectors.push(selectorList.slice(start, i).trim());
              start = i + 1;
            }
          }
          selectors.push(selectorList.slice(start).trim());

          for (const sel of selectors) {
            expect(
              sel,
              `unscoped custom style selector in provider=${provider} (${set.row})`,
            ).toContain(`[${FILE_ICONS_ATTR}]`);
            checkedRules++;
          }
        }
      }
    }

    expect(checkedRules).toBeGreaterThanOrEqual(8);
  });
});
