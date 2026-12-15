/**
 * Live `https://www.youtube.com/` Real Extension Diagnostic & Visual QA Script.
 *
 * Loads the REAL built Chrome MV3 extension (`dist/chrome/`) into `Google Chrome for Testing`
 * via `--headless=new --load-extension=...`, drives settings through the real extension
 * service worker (`chrome.storage.local.set`), visits live YouTube Home, Search (+ Guide Drawer),
 * Channel Videos, Watch, and Watch Comments pages under BOTH true Native Light (`html:not([dark])`)
 * and Native Dark (`html[dark]`) YouTube modes across Mocha (Mauve) & Latte (Blue),
 * collects deep DOM/cascade/variable/element forensics, and captures uniform 1280x800 PNGs.
 *
 * Usage:
 *   npx tsx tests/youtube-live-audit.ts [prefix=yt-after]
 */

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = process.cwd();
const DIST_CHROME = path.join(ROOT, 'dist', 'chrome');
const OUT_DIR =
  '/Users/wow/.gemini/antigravity/brain/a21e1d09-6d1c-46bc-b50d-af41d86f172d';
const VIEWPORT_WIDTH = 1280;
const VIEWPORT_HEIGHT = 800;

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

interface CdpTarget {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

function findFullChromeBinary(): string {
  const home = os.homedir();
  const pw = path.join(home, 'Library', 'Caches', 'ms-playwright');
  const candidates: string[] = [];
  if (fs.existsSync(pw)) {
    for (const entry of fs.readdirSync(pw).sort().reverse()) {
      if (entry.startsWith('chromium-')) {
        candidates.push(
          path.join(
            pw,
            entry,
            'chrome-mac-arm64',
            'Google Chrome for Testing.app',
            'Contents',
            'MacOS',
            'Google Chrome for Testing',
          ),
          path.join(
            pw,
            entry,
            'chrome-mac-x64',
            'Google Chrome for Testing.app',
            'Contents',
            'MacOS',
            'Google Chrome for Testing',
          ),
        );
      }
    }
  }
  candidates.push(
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  );
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('No full Chrome binary found for --load-extension testing.');
}

class CdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
  >();
  private listeners = new Map<string, Array<(p: Record<string, unknown>) => void>>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (evt) => {
      const msg = JSON.parse(String(evt.data)) as CdpMessage;
      if (msg.id !== undefined) {
        const h = this.pending.get(msg.id);
        if (h) {
          this.pending.delete(msg.id);
          if (msg.error) h.reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
          else h.resolve(msg.result ?? {});
        }
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) ?? []) fn(msg.params ?? {});
      }
    });
  }

  static connect(wsUrl: string): Promise<CdpClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      ws.addEventListener('open', () => resolve(new CdpClient(ws)));
      ws.addEventListener('error', (err) => reject(new Error(`WS error: ${String(err)}`)));
    });
  }

  send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method: string, fn: (p: Record<string, unknown>) => void): void {
    const list = this.listeners.get(method) ?? [];
    list.push(fn);
    this.listeners.set(method, list);
  }

  async evaluate<T>(expression: string): Promise<T> {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    const exc = res.exceptionDetails as
      | { text?: string; exception?: { description?: string } }
      | undefined;
    if (exc) {
      throw new Error(`Eval error: ${exc.exception?.description ?? exc.text ?? 'unknown'}`);
    }
    return (res.result as { value?: T } | undefined)?.value as T;
  }

  close(): void {
    this.ws.close();
  }
}

async function wait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function launchChromeWithExtension(binary: string): Promise<{
  proc: ChildProcess;
  debugPort: number;
  userDataDir: string;
}> {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctp-yt-live-'));
  const args = [
    '--headless=new',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    `--disable-extensions-except=${DIST_CHROME}`,
    `--load-extension=${DIST_CHROME}`,
    `--window-size=${VIEWPORT_WIDTH},${VIEWPORT_HEIGHT}`,
    '--mute-audio',
    'about:blank',
  ];

  const proc = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const debugPort = await new Promise<number>((resolve, reject) => {
    let stderrBuf = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for Chrome DevTools port. stderr:\n${stderrBuf}`));
    }, 20_000);
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
      const m = stderrBuf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (m?.[1]) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${String(code)}). stderr:\n${stderrBuf}`));
    });
  });

  return { proc, debugPort, userDataDir };
}

async function findExtensionServiceWorker(debugPort: number): Promise<CdpTarget> {
  for (let attempt = 0; attempt < 25; attempt++) {
    const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    const targets = (await res.json()) as CdpTarget[];
    const sw = targets.find(
      (t) =>
        (t.type === 'service_worker' || t.type === 'background_page') &&
        t.url.startsWith('chrome-extension://') &&
        t.url.endsWith('/background.js'),
    );
    if (sw && sw.webSocketDebuggerUrl) {
      return sw;
    }
    await wait(250);
  }
  const all = (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()) as CdpTarget[];
  throw new Error(
    `Extension service worker did not load. Targets: ${JSON.stringify(all.map((t) => ({ type: t.type, url: t.url })))}`,
  );
}

async function setExtensionSettings(
  swCdp: CdpClient,
  flavor: 'mocha' | 'latte',
  accent: 'mauve' | 'blue',
): Promise<void> {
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
  await swCdp.evaluate(`(async () => {
    await chrome.storage.local.set({ catppuccin_settings: ${JSON.stringify(settings)} });
    return true;
  })()`);
}

interface ElementProbe {
  found: boolean;
  bg?: string;
  color?: string;
  fill?: string;
  stroke?: string;
  border?: string;
  text?: string;
  cls?: string;
}

interface LiveCaseReport {
  key: string;
  label: string;
  screenshotPath: string;
  url: string;
  flavor: 'mocha' | 'latte';
  nativeMode: 'light' | 'dark';
  htmlDarkAttr: boolean;
  colorVersionAttr: string | null;
  styleElPresent: boolean;
  styleElBytes: number;
  stylesAfterCtpCount: number;
  logoPaths: Array<{ fill: string; stroke: string; attrFill: string | null }>;
  probes: Record<string, ElementProbe>;
  washOverlays: Array<{ cls: string; bg: string }>;
  leaks: Array<{ tag: string; id: string; cls: string; bg: string; color: string; w: number; h: number }>;
  consoleErrors: string[];
  pageErrors: string[];
}

interface LiveCaseConfig {
  key: string;
  label: string;
  url: string;
  flavor: 'mocha' | 'latte';
  accent: 'mauve' | 'blue';
  nativeMode: 'light' | 'dark';
  openDrawer?: boolean;
  scrollY?: number;
  screenshotFile: string;
}

async function runLiveCase(
  debugPort: number,
  swCdp: CdpClient,
  cfg: LiveCaseConfig,
): Promise<LiveCaseReport> {
  await setExtensionSettings(swCdp, cfg.flavor, cfg.accent);

  const targetRes = await fetch(
    `http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent('about:blank')}`,
    { method: 'PUT' },
  );
  const target = (await targetRes.json()) as CdpTarget;
  const cdp = await CdpClient.connect(target.webSocketDebuggerUrl!);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  try {
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: VIEWPORT_WIDTH,
      height: VIEWPORT_HEIGHT,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: cfg.nativeMode }],
    });

    // Clear cookies and set deterministic YouTube PREF cookie for true Native Light (f6=80000) vs Native Dark (f6=400)
    await cdp.send('Network.clearBrowserCookies');
    await cdp.send('Network.setCookie', {
      name: 'PREF',
      value: cfg.nativeMode === 'dark' ? 'f6=400&hl=en&gl=US' : 'f6=80000&hl=en&gl=US',
      domain: '.youtube.com',
      path: '/',
      secure: true,
    });
    await cdp.send('Network.setCookie', {
      name: 'SOCS',
      value: 'CAESHAgBEhJnd3NfMjAyNDEwMTAtMF9SQzIaAmVuIAEaBgiA_LyaBg',
      domain: '.youtube.com',
      path: '/',
      secure: true,
    });

    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error') {
        const args = (params.args as Array<{ value?: unknown; description?: string }>) ?? [];
        consoleErrors.push(args.map((a) => String(a.value ?? a.description ?? '')).join(' '));
      }
    });
    cdp.on('Runtime.exceptionThrown', (params) => {
      const details = params.exceptionDetails as {
        text?: string;
        exception?: { description?: string };
      };
      pageErrors.push(details.exception?.description ?? details.text ?? 'Uncaught exception');
    });

    const loaded = new Promise<void>((resolve) => {
      cdp.on('Page.loadEventFired', () => resolve());
    });

    await cdp.send('Page.navigate', { url: cfg.url });
    await Promise.race([loaded, wait(12_000)]);
    await wait(3500);

    if (cfg.openDrawer) {
      await cdp.evaluate(`(() => {
        const btn = document.querySelector('#guide-button button, button[aria-label="Guide"]');
        if (btn instanceof HTMLElement) btn.click();
      })()`);
      await wait(800);
    }

    if (cfg.scrollY) {
      await cdp.evaluate(`window.scrollTo(0, ${cfg.scrollY})`);
      await wait(1800);
    }

    const domData = await cdp.evaluate<{
      htmlDarkAttr: boolean;
      colorVersionAttr: string | null;
      styleElPresent: boolean;
      styleElBytes: number;
      stylesAfterCtpCount: number;
      logoPaths: Array<{ fill: string; stroke: string; attrFill: string | null }>;
      probes: Record<string, ElementProbe>;
      washOverlays: Array<{ cls: string; bg: string }>;
      leaks: Array<{ tag: string; id: string; cls: string; bg: string; color: string; w: number; h: number }>;
    }>(`(() => {
      const root = document.documentElement;
      const styleEl = document.getElementById('ctp-ext-style');
      const parent = styleEl ? styleEl.parentElement : null;
      const children = parent ? Array.from(parent.children) : [];
      const styleIdx = styleEl ? children.indexOf(styleEl) : -1;
      const stylesAfterCtpCount = styleIdx >= 0
        ? children.slice(styleIdx + 1).filter(el => el.tagName === 'STYLE' || (el.tagName === 'LINK' && el.getAttribute('rel') === 'stylesheet')).length
        : -1;

      const probeSel = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return { found: false };
        const cs = getComputedStyle(el);
        return {
          found: true,
          bg: cs.backgroundColor,
          color: cs.color,
          fill: cs.fill,
          stroke: cs.stroke,
          border: cs.borderColor,
          text: (el.textContent || '').trim().slice(0, 50),
          cls: String(el.className || '').slice(0, 60),
        };
      };

      const logoPaths = Array.from(document.querySelectorAll('ytd-topbar-logo-renderer svg path')).slice(0, 8).map(p => ({
        fill: getComputedStyle(p).fill,
        stroke: getComputedStyle(p).stroke,
        attrFill: p.getAttribute('fill'),
      }));

      const probes = {
        html: probeSel('html'),
        ytdApp: probeSel('ytd-app'),
        mastheadBg: probeSel('ytd-masthead #background, #frosted-glass'),
        drawer: probeSel('tp-yt-app-drawer #contentContainer'),
        guideInner: probeSel('ytd-guide-renderer'),
        feedNudge: probeSel('ytd-feed-nudge-renderer #content-wrapper'),
        feedNudgeTitle: probeSel('ytd-feed-nudge-renderer #title-container'),
        feedNudgeSub: probeSel('ytd-feed-nudge-renderer #subtitle-container'),
        channelMeta: probeSel('yt-content-metadata-view-model .yt-content-metadata-view-model__metadata-text, yt-content-metadata-view-model span'),
        sortByLabel: probeSel('yt-sort-filter-sub-menu-renderer #icon-label'),
        commentAuthor: probeSel('#author-text.ytd-comment-view-model span, ytd-author-comment-badge-renderer yt-formatted-string'),
        sideRailLabel: probeSel('.ytSideRailViewModelHost .ytSpecButtonShapeWithLabelLabel, .ytSpecButtonShapeWithLabelLabel'),
        expandBtn: probeSel('tp-yt-paper-button#expand, #expand.ytd-text-inline-expander'),
        searchBox: probeSel('.ytSearchboxComponentInputBox'),
        playerProgress: probeSel('.ytp-play-progress'),
      };

      const washOverlays = Array.from(document.querySelectorAll('[class*="contribYtLightShapeStaticWashLight"]')).slice(0, 10).map(el => ({
        cls: String(el.className || '').slice(0, 80),
        bg: getComputedStyle(el).backgroundColor,
      }));

      const leaks = [];
      const all = document.querySelectorAll('body *');
      for (let i = 0; i < all.length && leaks.length < 30; i++) {
        const el = all[i];
        const tag = el.tagName;
        if (tag === 'VIDEO' || tag === 'IMG' || tag === 'SVG' || tag === 'PATH' || tag === 'SCRIPT' || tag === 'STYLE') continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 50 || rect.height < 18 || rect.bottom < 0 || rect.top > 820) continue;
        const cs = getComputedStyle(el);
        if (cs.visibility === 'hidden' || cs.opacity === '0') continue;
        const bg = cs.backgroundColor;
        const isWhite = /^rgba?\\(25[0-5],\\s*25[0-5],\\s*25[0-5](?:,\\s*(?!0\\))[\\d.]+)?\\)$/.test(bg);
        const isLightGray = /^rgba?\\(24[0-9],\\s*24[0-9],\\s*24[0-9]/.test(bg);
        const isDarkYt = /^rgba?\\((15,\\s*15,\\s*15|33,\\s*33,\\s*33|24,\\s*24,\\s*24|39,\\s*39,\\s*39|0,\\s*0,\\s*0)(?:,\\s*(?!0\\))[\\d.]+)?\\)$/.test(bg);
        const clsStr = String(el.className || '');
        if ((${JSON.stringify(cfg.flavor)} === 'mocha' && (isWhite || isLightGray || isDarkYt)) || (${JSON.stringify(cfg.flavor)} === 'latte' && isDarkYt)) {
          if (!clsStr.includes('TouchFeedback') && !clsStr.includes('yt-interaction') && !clsStr.includes('html5-video-player') && !clsStr.includes('ytp-') && el.id !== 'scrim') {
            leaks.push({ tag, id: el.id || '', cls: clsStr.slice(0, 80), bg, color: cs.color, w: Math.round(rect.width), h: Math.round(rect.height) });
          }
        }
      }

      return {
        htmlDarkAttr: root.hasAttribute('dark'),
        colorVersionAttr: root.getAttribute('color-version'),
        styleElPresent: Boolean(styleEl),
        styleElBytes: styleEl?.textContent?.length ?? 0,
        stylesAfterCtpCount,
        logoPaths,
        probes,
        washOverlays,
        leaks,
      };
    })()`);

    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const outPath = path.join(OUT_DIR, cfg.screenshotFile);
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(outPath, Buffer.from(String(shot.data ?? ''), 'base64'));

    console.log(
      `[CAPTURED] ${cfg.key} (html[dark]=${domData.htmlDarkAttr}, color-version=${domData.colorVersionAttr}, stylesAfter=${domData.stylesAfterCtpCount}, leaks=${domData.leaks.length}) -> ${outPath}`,
    );

    return {
      key: cfg.key,
      label: cfg.label,
      screenshotPath: outPath,
      url: cfg.url,
      flavor: cfg.flavor,
      nativeMode: cfg.nativeMode,
      ...domData,
      consoleErrors,
      pageErrors,
    };
  } finally {
    cdp.close();
    await fetch(`http://127.0.0.1:${debugPort}/json/close/${target.id}`).catch(() => {});
  }
}

async function main(): Promise<void> {
  const prefix = process.argv[2] || 'yt-after';
  const binary = findFullChromeBinary();
  console.log(`Launching Chrome for Testing with real extension: ${binary}`);
  const { proc, debugPort, userDataDir } = await launchChromeWithExtension(binary);

  try {
    const sw = await findExtensionServiceWorker(debugPort);
    console.log(`Extension Service Worker loaded: ${sw.url}`);
    const swCdp = await CdpClient.connect(sw.webSocketDebuggerUrl!);

    try {
      const watchUrl = 'https://www.youtube.com/watch?v=aqz-KE-bpKQ';
      const cases: LiveCaseConfig[] = [
        {
          key: 'home-mocha-nativelight',
          label: 'Home: Mocha (Mauve) on TRUE Native Light YouTube',
          url: 'https://www.youtube.com/',
          flavor: 'mocha',
          accent: 'mauve',
          nativeMode: 'light',
          screenshotFile: `${prefix}-home-mocha-nativelight.png`,
        },
        {
          key: 'home-mocha-nativedark',
          label: 'Home: Mocha (Mauve) on Native Dark YouTube',
          url: 'https://www.youtube.com/',
          flavor: 'mocha',
          accent: 'mauve',
          nativeMode: 'dark',
          screenshotFile: `${prefix}-home-mocha-nativedark.png`,
        },
        {
          key: 'home-latte-nativedark',
          label: 'Home: Latte (Blue) on Native Dark YouTube',
          url: 'https://www.youtube.com/',
          flavor: 'latte',
          accent: 'blue',
          nativeMode: 'dark',
          screenshotFile: `${prefix}-home-latte-nativedark.png`,
        },
        {
          key: 'home-latte-nativelight',
          label: 'Home: Latte (Blue) on TRUE Native Light YouTube',
          url: 'https://www.youtube.com/',
          flavor: 'latte',
          accent: 'blue',
          nativeMode: 'light',
          screenshotFile: `${prefix}-home-latte-nativelight.png`,
        },
        {
          key: 'search-mocha-nativelight',
          label: 'Search + Drawer: Mocha (Mauve) on TRUE Native Light YouTube',
          url: 'https://www.youtube.com/results?search_query=catppuccin',
          flavor: 'mocha',
          accent: 'mauve',
          nativeMode: 'light',
          openDrawer: true,
          screenshotFile: `${prefix}-search-mocha-nativelight.png`,
        },
        {
          key: 'channel-mocha-nativelight',
          label: 'Channel Videos: Mocha (Mauve) on TRUE Native Light YouTube',
          url: 'https://www.youtube.com/@BlenderOfficial/videos',
          flavor: 'mocha',
          accent: 'mauve',
          nativeMode: 'light',
          screenshotFile: `${prefix}-channel-mocha-nativelight.png`,
        },
        {
          key: 'channel-latte-nativedark',
          label: 'Channel + Drawer: Latte (Blue) on Native Dark YouTube',
          url: 'https://www.youtube.com/@BlenderOfficial/videos',
          flavor: 'latte',
          accent: 'blue',
          nativeMode: 'dark',
          openDrawer: true,
          screenshotFile: `${prefix}-channel-latte-nativedark.png`,
        },
        {
          key: 'watch-mocha-nativedark',
          label: 'Watch: Mocha (Mauve) on Native Dark YouTube',
          url: watchUrl,
          flavor: 'mocha',
          accent: 'mauve',
          nativeMode: 'dark',
          screenshotFile: `${prefix}-watch-mocha-nativedark.png`,
        },
        {
          key: 'watch-latte-nativedark',
          label: 'Watch: Latte (Blue) on Native Dark YouTube',
          url: watchUrl,
          flavor: 'latte',
          accent: 'blue',
          nativeMode: 'dark',
          screenshotFile: `${prefix}-watch-latte-nativedark.png`,
        },
        {
          key: 'watch-comments-mocha-nativelight',
          label: 'Watch Comments + Rail: Mocha (Mauve) on TRUE Native Light YouTube',
          url: watchUrl,
          flavor: 'mocha',
          accent: 'mauve',
          nativeMode: 'light',
          scrollY: 480,
          screenshotFile: `${prefix}-watch-comments-mocha-nativelight.png`,
        },
      ];

      const reports: LiveCaseReport[] = [];
      for (const c of cases) {
        reports.push(await runLiveCase(debugPort, swCdp, c));
      }

      const reportPath = path.join(OUT_DIR, `${prefix}-forensics.json`);
      fs.writeFileSync(reportPath, JSON.stringify(reports, null, 2), 'utf8');
      console.log(`\nSaved ${reports.length} live YouTube reports -> ${reportPath}`);
    } finally {
      swCdp.close();
    }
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
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // ignore temp cleanup races
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
