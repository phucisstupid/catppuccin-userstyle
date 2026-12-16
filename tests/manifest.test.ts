import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  collectRelativeFilesRecursive,
  computeGlobalCompilerHash,
} from '../scripts/compiler/less-pipeline';
import {
  FILE_EXPLORER_PROVIDERS,
  LIVE_ICON_PREVIEW_SPECS,
} from '../src/shared/file-icons-meta';
import { getPrepaintVariants } from '../src/shared/prepaint';

const ROOT = process.cwd();
const CHROME_DIST = path.join(ROOT, 'dist', 'chrome');
const FIREFOX_DIST = path.join(ROOT, 'dist', 'firefox');
const GENERATED_STYLES_DIR = path.join(ROOT, 'generated', 'styles');

interface ManifestShape {
  manifest_version: number;
  name: string;
  version: string;
  description: string;
  icons: Record<string, string>;
  action: {
    default_popup?: string;
    default_title?: string;
    default_icon?: Record<string, string>;
  };
  options_ui?: {
    page: string;
    open_in_tab?: boolean;
  };
  permissions?: string[];
  host_permissions?: string[];
  web_accessible_resources?: unknown[];
  content_scripts?: Array<{
    matches: string[];
    js?: string[];
    run_at?: string;
    all_frames?: boolean;
  }>;
  commands?: Record<string, { suggested_key?: Record<string, string>; description?: string }>;
  background?: {
    service_worker?: string;
    scripts?: string[];
    type?: string;
  };
  minimum_chrome_version?: string;
  browser_specific_settings?: {
    gecko?: {
      id?: string;
      strict_min_version?: string;
      data_collection_permissions?: {
        required?: string[];
      };
    };
  };
}

function readJson<T>(filePath: string): T {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ZIP_SIGNATURE = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

function assertPngValid(absPath: string): void {
  expect(fs.existsSync(absPath), `Expected icon file to exist: ${absPath}`).toBe(true);
  const buf = fs.readFileSync(absPath);
  expect(buf.byteLength).toBeGreaterThan(64);
  expect(buf.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
}

describe('MV3 built manifests (Chrome & Firefox)', () => {
  const pkg = readJson<{ version: string }>(path.join(ROOT, 'package.json'));
  const chromeManifestPath = path.join(CHROME_DIST, 'manifest.json');
  const firefoxManifestPath = path.join(FIREFOX_DIST, 'manifest.json');

  it('produces built manifest.json files for both Chrome and Firefox', () => {
    expect(fs.existsSync(chromeManifestPath)).toBe(true);
    expect(fs.existsSync(firefoxManifestPath)).toBe(true);
  });

  it('satisfies shared MV3 manifest requirements (all_frames: false, no styles/* in web_accessible_resources)', () => {
    for (const [browser, distDir, manifestPath] of [
      ['chrome', CHROME_DIST, chromeManifestPath],
      ['firefox', FIREFOX_DIST, firefoxManifestPath],
    ] as const) {
      const m = readJson<ManifestShape>(manifestPath);

      expect(m.manifest_version, `${browser} manifest_version`).toBe(3);
      expect(m.version, `${browser} version matches package.json`).toBe(pkg.version);
      expect(m.name).toBeTruthy();
      expect(m.description).toBeTruthy();

      expect(m.permissions).toEqual(expect.arrayContaining(['storage', 'scripting', 'activeTab']));
      expect(m.host_permissions).toEqual(
        expect.arrayContaining(['http://*/*', 'https://*/*']),
      );

      // Zero-FOUC content script configuration: top-frame only in manifest (curated iframes handled dynamically)
      expect(m.content_scripts).toBeDefined();
      expect(m.content_scripts?.length).toBe(1);
      const cs = m.content_scripts![0]!;
      expect(cs.run_at).toBe('document_start');
      expect(cs.js).toEqual(['content.js']);
      expect(cs.all_frames).toBe(false);
      expect(cs.matches).toEqual(expect.arrayContaining(['http://*/*', 'https://*/*']));

      // Anti-fingerprinting: styles/*, icons-pack/*, and prepaint/* must NEVER be exposed in web_accessible_resources
      const warJson = JSON.stringify(m.web_accessible_resources ?? []);
      expect(warJson, `${browser}: styles/* must not be web_accessible`).not.toContain('styles');
      expect(warJson, `${browser}: icons-pack/* must not be web_accessible`).not.toContain(
        'icons-pack',
      );
      expect(warJson, `${browser}: prepaint/* must not be web_accessible`).not.toContain(
        'prepaint',
      );

      // Action popup, options UI, and keyboard command
      expect(m.action.default_popup).toBe('ui/popup/popup.html');
      expect(m.options_ui?.page).toBe('ui/options/options.html');
      expect(m.commands?.['toggle-site']).toBeDefined();

      // Verify all icon PNGs exist in dist and have valid PNG signatures
      for (const size of ['16', '32', '48', '128']) {
        const iconRel = m.icons[size];
        expect(iconRel, `${browser} icon ${size}`).toBeTruthy();
        assertPngValid(path.join(distDir, iconRel!));
        expect(m.action.default_icon?.[size]).toBe(iconRel);
      }
    }
  });

  it('enforces Chrome MV3 service_worker compliance with zero Firefox-only fields', () => {
    const chrome = readJson<ManifestShape>(chromeManifestPath);

    expect(chrome.background?.service_worker).toBe('background.js');
    expect(chrome.background?.scripts).toBeUndefined();
    expect(chrome.browser_specific_settings).toBeUndefined();
    expect(chrome.minimum_chrome_version).toBe('121');

    const srcChrome = readJson<ManifestShape>(path.join(ROOT, 'manifests', 'chrome.json'));
    expect(srcChrome.minimum_chrome_version).toBe('121');

    const bgPath = path.join(CHROME_DIST, chrome.background!.service_worker!);
    expect(fs.existsSync(bgPath)).toBe(true);
    expect(fs.statSync(bgPath).size).toBeGreaterThan(100);
  });

  it('enforces Firefox MV3 background.scripts and gecko/AMO compliance', () => {
    const firefox = readJson<ManifestShape>(firefoxManifestPath);

    expect(firefox.background?.scripts).toEqual(['background.js']);
    expect(firefox.background?.service_worker).toBeUndefined();

    const gecko = firefox.browser_specific_settings?.gecko;
    expect(gecko).toBeDefined();
    expect(gecko?.id).toMatch(/^[^@\s]+@[^@\s]+\.[^@\s]+$/);
    expect(gecko?.strict_min_version).toBe('140.0');
    expect(gecko?.data_collection_permissions?.required).toEqual(['none']);

    // Source manifest also pinned to 140.0 (Firefox ESR + WebDriver BiDi userActivation)
    const srcFirefox = readJson<ManifestShape>(path.join(ROOT, 'manifests', 'firefox.json'));
    expect(srcFirefox.browser_specific_settings?.gecko?.strict_min_version).toBe('140.0');

    for (const script of firefox.background!.scripts!) {
      const scriptPath = path.join(FIREFOX_DIST, script);
      expect(fs.existsSync(scriptPath)).toBe(true);
      expect(fs.statSync(scriptPath).size).toBeGreaterThan(100);
    }
  });

  it('verifies ALL built content, popup, options, shared UI artifacts, all 130 styles/*.json bundles, and MV3 CSP', () => {
    const expectedBundles = fs
      .readdirSync(GENERATED_STYLES_DIR)
      .filter((f) => f.endsWith('.json'))
      .sort();
    expect(expectedBundles).toHaveLength(130);

    for (const [browser, distDir] of [
      ['chrome', CHROME_DIST],
      ['firefox', FIREFOX_DIST],
    ] as const) {
      const m = readJson<ManifestShape>(path.join(distDir, 'manifest.json'));
      expect(
        m.description.length,
        `[${browser}] Chrome Web Store requires manifest description <= 132 chars`,
      ).toBeLessThanOrEqual(132);

      const contentJs = path.join(distDir, m.content_scripts![0]!.js![0]!);
      expect(fs.existsSync(contentJs), `[${browser}] Missing ${contentJs}`).toBe(true);
      expect(fs.statSync(contentJs).size).toBeGreaterThan(100);

      const fileIconsJs = path.join(distDir, 'file-icons.js');
      expect(fs.existsSync(fileIconsJs), `[${browser}] Missing ${fileIconsJs}`).toBe(true);
      expect(fs.statSync(fileIconsJs).size).toBeGreaterThan(100);

      const popupHtml = path.join(distDir, m.action.default_popup!);
      expect(fs.existsSync(popupHtml), `[${browser}] Missing ${popupHtml}`).toBe(true);
      expect(fs.existsSync(path.join(path.dirname(popupHtml), 'popup.js'))).toBe(true);
      expect(fs.existsSync(path.join(path.dirname(popupHtml), 'popup.css'))).toBe(true);

      const optionsHtml = path.join(distDir, m.options_ui!.page);
      expect(fs.existsSync(optionsHtml), `[${browser}] Missing ${optionsHtml}`).toBe(true);
      expect(fs.existsSync(path.join(path.dirname(optionsHtml), 'options.js'))).toBe(true);
      expect(fs.existsSync(path.join(path.dirname(optionsHtml), 'options.css'))).toBe(true);

      const sharedThemeCss = path.join(distDir, 'ui', 'shared', 'theme.css');
      expect(fs.existsSync(sharedThemeCss), `[${browser}] Missing ${sharedThemeCss}`).toBe(true);

      // All 130 compiled style bundles (128 upstream + lazy discord & gitlab) present inside dist/<browser>/styles/
      const distStylesDir = path.join(distDir, 'styles');
      expect(fs.existsSync(distStylesDir), `[${browser}] Missing styles/`).toBe(true);
      const distBundles = fs
        .readdirSync(distStylesDir)
        .filter((f) => f.endsWith('.json'))
        .sort();
      expect(distBundles, `[${browser}] styles/*.json count`).toEqual(expectedBundles);
      expect(distBundles).toContain('youtube.json');
      expect(distBundles).toContain('github.json');
      expect(distBundles).toContain('seventv-twitch.json');
      expect(distBundles).toContain('discord.json');
      expect(distBundles).toContain('gitlab.json');

      // Compiled 656-icon File Explorer Icons pack (Schema v2) present inside dist/<browser>/icons-pack/
      const distIconsPack = path.join(distDir, 'icons-pack', 'file-explorer-icons.json');
      expect(fs.existsSync(distIconsPack), `[${browser}] Missing icons-pack/file-explorer-icons.json`).toBe(
        true,
      );
      const parsedPack = readJson<{ version: number; iconCount: number; icons: Record<string, string> }>(
        distIconsPack,
      );
      expect([1, 2]).toContain(parsedPack.version);
      expect(parsedPack.iconCount, `[${browser}] icons-pack iconCount`).toBe(656);
      expect(Object.keys(parsedPack.icons), `[${browser}] icons-pack icons length`).toHaveLength(
        656,
      );

      // Zero SVG icon bloat, zero catalog descriptions, and zero inline site CSS inside content.js & popup.js
      const contentJsText = fs.readFileSync(contentJs, 'utf8');
      expect(contentJsText, `[${browser}] content.js must not inline vscode-icons SVGs`).not.toContain(
        '--vscode-ctp-blue',
      );
      expect(contentJsText, `[${browser}] content.js must not inline vscode-icons SVGs`).not.toContain(
        '--vscode-ctp-mauve',
      );
      expect(contentJsText, `[${browser}] content.js must not inline UI catalog descriptions`).not.toContain(
        'Soothing pastel theme for',
      );
      expect(contentJsText, `[${browser}] content.js must not inline GitLab/Discord site CSS`).not.toContain(
        '--gl-background-color',
      );
      expect(
        contentJsText,
        `[${browser}] content.js must not inline FileExplorerIconsEngine (split to file-icons.js)`,
      ).not.toContain('PRIVATE_TreeView-item-content');
      expect(
        contentJsText,
        `[${browser}] content.js must not inline FileExplorerIconsEngine style id`,
      ).not.toContain('ctp-file-icons-style');
      expect(
        contentJsText,
        `[${browser}] content.js must not register bfcache-blocking beforeunload listeners`,
      ).not.toContain('beforeunload');
      expect(
        contentJsText,
        `[${browser}] content.js must have __EXT_VERSION__ replaced at build time`,
      ).not.toContain('__EXT_VERSION__');
      expect(
        contentJsText,
        `[${browser}] content.js must have ZERO host localStorage access (extension-private storage.session only)`,
      ).not.toContain('localStorage');
      expect(
        contentJsText,
        `[${browser}] content.js must have ZERO host sessionStorage access (extension-private storage.session only)`,
      ).not.toContain('sessionStorage');
      expect(
        contentJsText,
        `[${browser}] content.js must not ship Node-only process.execArgv hack`,
      ).not.toContain('execArgv');
      expect(
        contentJsText,
        `[${browser}] content.js must never alter scrollbar layout geometry with width:10px`,
      ).not.toContain('width:10px');
      expect(
        contentJsText,
        `[${browser}] content.js must never touch storage.session directly (TRUSTED_CONTEXTS only)`,
      ).not.toContain('storage.session');
      expect(
        contentJsText,
        `[${browser}] content.js must never reference TRUSTED_AND_UNTRUSTED`,
      ).not.toContain('TRUSTED_AND_UNTRUSTED');
      expect(
        contentJsText,
        `[${browser}] content.js must never reference setAccessLevel`,
      ).not.toContain('setAccessLevel');
      expect(
        contentJsText,
        `[${browser}] content.js must not bundle dead storage.session LRU index code`,
      ).not.toContain('ctp_warm_v2:__index');
      // Verify dynamic `adaptive.js` split: adaptive engine tokens MUST be present in `adaptive.js`
      // and strictly ABSENT from `content.js` (0 bytes parsed on curated/disabled sites!)
      const adaptiveJsPath = path.join(distDir, 'adaptive.js');
      expect(fs.existsSync(adaptiveJsPath), `[${browser}] Missing adaptive.js`).toBe(true);
      const adaptiveJsText = fs.readFileSync(adaptiveJsPath, 'utf8');
      expect(
        adaptiveJsText,
        `[${browser}] adaptive.js must contain AdaptiveHarmonizer marker data-ctp-border-edges`,
      ).toContain('data-ctp-border-edges');
      expect(
        contentJsText,
        `[${browser}] content.js must NOT bundle AdaptiveHarmonizer (data-ctp-border-edges)`,
      ).not.toContain('data-ctp-border-edges');

      // Lean production content.js budget & zero-dead-code checks (Round 11):
      // <= 85 KiB raw minified, 0 bytes of css-sanitize (`stripRemoteCssImports`) or test memory warm-cache backend
      const contentJsBytes = Buffer.byteLength(contentJsText, 'utf8');
      expect(
        contentJsBytes,
        `[${browser}] content.js raw size (${contentJsBytes} B) must stay <= 85 KiB`,
      ).toBeLessThanOrEqual(85 * 1024);
      expect(
        contentJsText,
        `[${browser}] content.js must NOT bundle css-sanitize.ts (stripRemoteCssImports / stripRemoteCssUrls)`,
      ).not.toContain('stripRemoteCssImports');
      expect(
        contentJsText,
        `[${browser}] content.js must NOT bundle test-only in-memory warm cache backend (readMemoryFastThemeCache)`,
      ).not.toContain('readMemoryFastThemeCache');

      // Round 12 lean-bundle negative checks:
      // 0 bytes of background-only message validators or test-only controller methods in content.js
      for (const forbidden of [
        'UPDATE_SETTINGS',
        'IMPORT_SETTINGS',
        'UPSERT_SITE_RULE',
        'flushAdaptiveSync',
        'getInjector',
        'rescanFileIconsSync',
        'getAdaptiveHarmonizer',
      ]) {
        expect(
          contentJsText,
          `[${browser}] content.js must NOT bundle background/test symbol "${forbidden}"`,
        ).not.toContain(forbidden);
      }

      // Non-vacuous UI icon metadata leak check: derive exact real strings from `file-icons-meta.ts`
      // and assert POSITIVE presence in `options.js` AND NEGATIVE absence in `content.js`, `background.js`, `popup.js`!
      const bgJsText = fs.readFileSync(path.join(distDir, 'background.js'), 'utf8');
      const popupJsText = fs.readFileSync(path.join(path.dirname(popupHtml), 'popup.js'), 'utf8');
      expect(
        popupJsText,
        `[${browser}] popup.js must NOT bundle css-sanitize.ts (stripRemoteCssImports)`,
      ).not.toContain('stripRemoteCssImports');
      expect(
        popupJsText,
        `[${browser}] popup.js must NOT bundle css-sanitize.ts (stripRemoteCssUrls)`,
      ).not.toContain('stripRemoteCssUrls');
      expect(
        Buffer.byteLength(popupJsText, 'utf8'),
        `[${browser}] popup.js raw size must stay <= 40 KiB after storage-light split`,
      ).toBeLessThanOrEqual(40 * 1024);
      const optionsJsText = fs.readFileSync(
        path.join(path.dirname(optionsHtml), 'options.js'),
        'utf8',
      );
      const providerDescriptionSamples = FILE_EXPLORER_PROVIDERS.map((p) => p.description);
      const uniquePreviewSample = LIVE_ICON_PREVIEW_SPECS[0]!.iconId; // 'folder_src_open'
      expect(providerDescriptionSamples.length).toBeGreaterThan(0);
      expect(uniquePreviewSample).toBeTruthy();

      for (const desc of providerDescriptionSamples) {
        expect(
          optionsJsText,
          `[${browser}] options.js must contain FILE_EXPLORER_PROVIDERS description "${desc}"`,
        ).toContain(desc);
        for (const [bundleName, bundleText] of [
          ['content.js', contentJsText],
          ['background.js', bgJsText],
          ['popup.js', popupJsText],
        ] as const) {
          expect(
            bundleText,
            `[${browser}] ${bundleName} must not bundle FILE_EXPLORER_PROVIDERS description "${desc}"`,
          ).not.toContain(desc);
        }
      }
      expect(
        optionsJsText,
        `[${browser}] options.js must contain canonical LIVE_ICON_PREVIEW_SPECS entry "${uniquePreviewSample}"`,
      ).toContain(uniquePreviewSample);
      expect(
        optionsJsText,
        `[${browser}] options.js must not contain removed dead export FILE_ICON_PREVIEW_SAMPLES`,
      ).not.toContain('FILE_ICON_PREVIEW_SAMPLES');
      for (const [bundleName, bundleText] of [
        ['content.js', contentJsText],
        ['background.js', bgJsText],
        ['popup.js', popupJsText],
      ] as const) {
        expect(
          bundleText,
          `[${browser}] ${bundleName} must not bundle LIVE_ICON_PREVIEW_SPECS entry "${uniquePreviewSample}"`,
        ).not.toContain(uniquePreviewSample);
      }

      expect(popupJsText, `[${browser}] popup.js must not inline UI catalog descriptions`).not.toContain(
        'Soothing pastel theme for',
      );
      expect(
        popupJsText,
        `[${browser}] prod popup.js must tree-shake standalone preview fixtures`,
      ).not.toContain('PR #2341 + 2026 v2_0 Fix');
      expect(
        popupJsText,
        `[${browser}] prod popup.js must tree-shake standalone Twitch overlay fixture`,
      ).not.toContain('7TV (Twitch Overlay)');
      expect(
        optionsJsText,
        `[${browser}] options.js must not make redundant GET_ADAPTERS IPC calls`,
      ).not.toContain('GET_ADAPTERS');

      // All 38 native MV3 pre-paint CSS assets emitted in dist/<browser>/prepaint/
      const expectedPrepaint = getPrepaintVariants();
      expect(expectedPrepaint).toHaveLength(38);
      for (const variant of expectedPrepaint) {
        const absPrepaint = path.join(distDir, variant.path);
        expect(fs.existsSync(absPrepaint), `[${browser}] Missing ${variant.path}`).toBe(true);
        const content = fs.readFileSync(absPrepaint, 'utf8');
        expect(content, `[${browser}] ${variant.path} exact content`).toBe(variant.css);
        expect(content).toContain('data-ctp-disabled="1"');
        expect(content).toContain('data-ctp-pending="1"');
      }

      // Strict MV3 Extension CSP compliance on UI HTML
      for (const htmlFile of [popupHtml, optionsHtml]) {
        const html = fs.readFileSync(htmlFile, 'utf8');
        expect(html, `${htmlFile}: no inline <script>`).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
        expect(html, `${htmlFile}: no inline event handlers`).not.toMatch(/\son[a-z]+\s*=/i);
        expect(html, `${htmlFile}: no external stylesheet/script CDN URLs`).not.toMatch(
          /(?:href|src)\s*=\s*["']https?:\/\//i,
        );
      }
    }
  });

  it('verifies packaged dist/catppuccin-chrome.zip and dist/catppuccin-firefox.xpi archives exist, are valid ZIPs, and ship all 4 MIT license files', () => {
    const expectedLicenses = [
      'licenses/LICENSE',
      'licenses/catppuccin-userstyles-LICENSE',
      'licenses/catppuccin-file-explorer-icons-LICENSE',
      'licenses/vscode-icons-LICENSE',
    ];

    const listZipEntryNames = (buf: Buffer): Set<string> => {
      const names = new Set<string>();
      // Parse ZIP Central Directory headers (PK\x01\x02) cleanly without external CLI dependencies
      let offset = 0;
      while (offset + 46 <= buf.byteLength) {
        const idx = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), offset);
        if (idx === -1 || idx + 46 > buf.byteLength) break;
        const nameLen = buf.readUInt16LE(idx + 28);
        const extraLen = buf.readUInt16LE(idx + 30);
        const commentLen = buf.readUInt16LE(idx + 32);
        const nameStart = idx + 46;
        const nameEnd = nameStart + nameLen;
        if (nameEnd <= buf.byteLength) {
          names.add(buf.subarray(nameStart, nameEnd).toString('utf8'));
        }
        offset = nameEnd + extraLen + commentLen;
      }
      return names;
    };

    for (const archive of ['catppuccin-chrome.zip', 'catppuccin-firefox.xpi']) {
      const absPath = path.join(ROOT, 'dist', archive);
      expect(fs.existsSync(absPath), `Missing packaged archive ${archive}`).toBe(true);
      const buf = fs.readFileSync(absPath);
      expect(buf.byteLength).toBeGreaterThan(500_000); // Contains all 130 compiled style bundles + extension assets
      expect(buf.subarray(0, 4).equals(ZIP_SIGNATURE), `${archive} valid ZIP magic`).toBe(true);

      const entries = listZipEntryNames(buf);
      for (const licensePath of expectedLicenses) {
        expect(entries.has(licensePath), `${archive} must contain ${licensePath}`).toBe(true);
      }
    }

    // Strict build in scripts/build.ts must enforce exact 1-to-1 ADAPTER_METADATA bundle coverage (all 130)
    const buildSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'build.ts'), 'utf8');
    expect(buildSrc).toContain('new Set(ADAPTER_METADATA.map(');
  });

  it('recursively hashes nested vendor/catppuccin-userstyles/lib subdirectories in computeGlobalCompilerHash()', () => {
    const vendorLibDir = path.join(ROOT, 'vendor', 'catppuccin-userstyles', 'lib');
    const relFiles = collectRelativeFilesRecursive(vendorLibDir);
    expect(relFiles).toContain('std/v1.less');
    expect(relFiles).toContain('mediawiki/v1.less');

    const tmpLibDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctp-lib-hash-test-'));
    try {
      fs.cpSync(vendorLibDir, tmpLibDir, { recursive: true });
      const baseHash = computeGlobalCompilerHash(vendorLibDir);
      expect(computeGlobalCompilerHash(tmpLibDir)).toBe(baseHash);

      // Mutating a nested file under lib/std/ MUST invalidate the global compiler hash
      const nestedStd = path.join(tmpLibDir, 'std', 'v1.less');
      fs.appendFileSync(nestedStd, '\n/* cache-invalidation-probe */\n', 'utf8');
      expect(computeGlobalCompilerHash(tmpLibDir)).not.toBe(baseHash);

      // Mutating transitive src/shared/storage-light.ts MUST also invalidate computeGlobalCompilerHash() (Round 12 P2 #7)
      const storageLightPath = path.join(ROOT, 'src', 'shared', 'storage-light.ts');
      const origReadFileSync = fs.readFileSync.bind(fs);
      const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(((
        p: fs.PathOrFileDescriptor,
        options?: unknown,
      ) => {
        const res = origReadFileSync(p, options as BufferEncoding);
        if (typeof p === 'string' && path.resolve(p) === path.resolve(storageLightPath)) {
          if (Buffer.isBuffer(res)) {
            return Buffer.concat([res, Buffer.from('\n/* storage-light-probe */\n')]);
          }
          return `${String(res)}\n/* storage-light-probe */\n`;
        }
        return res;
      }) as typeof fs.readFileSync);
      try {
        expect(computeGlobalCompilerHash(vendorLibDir)).not.toBe(baseHash);
      } finally {
        readSpy.mockRestore();
      }
    } finally {
      fs.rmSync(tmpLibDir, { recursive: true, force: true });
    }
  });

  it('verifies built dist/chrome/manifest.json is fresh relative to manifests/ and src/', () => {
    const builtMtime = fs.statSync(chromeManifestPath).mtimeMs;
    const newestMtimeIn = (dir: string): number => {
      let max = 0;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          max = Math.max(max, newestMtimeIn(full));
        } else {
          max = Math.max(max, fs.statSync(full).mtimeMs);
        }
      }
      return max;
    };
    const latestManifestSrc = newestMtimeIn(path.join(ROOT, 'manifests'));
    const latestSrc = newestMtimeIn(path.join(ROOT, 'src'));
    expect(
      builtMtime + 2000,
      'dist/chrome/manifest.json appears stale — run `npm run package` before `npm test`',
    ).toBeGreaterThanOrEqual(Math.max(latestManifestSrc, latestSrc));
  });

  it('includes required legal, privacy, contributor, and vendored MIT license files', () => {
    const requiredDocs = [
      'LICENSE',
      'PRIVACY.md',
      'CONTRIBUTING.md',
      path.join('vendor', 'catppuccin-userstyles', 'LICENSE'),
      path.join('vendor', 'catppuccin-file-explorer-icons', 'LICENSE'),
    ];
    for (const relPath of requiredDocs) {
      const absPath = path.join(ROOT, relPath);
      expect(fs.existsSync(absPath), `Missing required legal/store doc: ${relPath}`).toBe(true);
      expect(fs.readFileSync(absPath, 'utf8').trim().length).toBeGreaterThan(100);
    }
  });
});
