/**
 * Real-Extension Headless Chromium E2E Verification (`--load-extension=dist/chrome`).
 *
 * Zero mocked `window.chrome` — loads the actual built Chrome MV3 extension in a real
 * Chromium instance via CDP and verifies end-to-end across 8 live MV3 checks:
 * 1. Options page hosted in a real tab (`open_in_tab: true`): changing flavor -> Latte
 *    and accent -> Blue persists to `chrome.storage.local` (no Unauthorized sender error),
 *    survives reload, and cleanly restores Mocha + Mauve.
 * 2. Real HTTP page navigation (`/page-a` -> link click -> `/page-b`): `#ctp-ext-style`
 *    mounts with `data-ctp-flavor="mocha"`, host `localStorage` & `sessionStorage` stay
 *    strictly 0 bytes, and non-curated adaptive `127.0.0.1` writes 0 `ctp_warm_v2:*` entries
 *    to `chrome.storage.session` (enforcing the curated-only warm-cache policy).
 * 3. Curated warm-cache flavor-switch purge (`ctp_warm_v2:https://github.com:default` purged
 *    on Mocha -> Latte) + live open-tab Mocha -> Latte computed styles + fresh-load Global
 *    Mocha with per-site Latte override (proving `prepaint/mocha.css` `:not([data-ctp-flavor])`
 *    never hijacks `<html>` background or `color-scheme`).
 * 4. Real Popup page (`chrome-extension://<id>/ui/popup/popup.html`): renders live controls
 *    with zero console or uncaught exceptions.
 * 5. Live Chromium scrollbars (`/scrollbars`): `:root` `scrollbar-color` themed Catppuccin,
 *    `body` & `.carousel` reset to `auto`, and `.carousel::-webkit-scrollbar{display:none}`
 *    keeps `offsetWidth - clientWidth === 0`.
 * 6. Strict CSP `style-src 'none'` fallback (`/csp-strict`): host inline `<style>` blocked
 *    while `<body>` themes to Mocha `rgb(30, 30, 46)` and live `chrome.scripting.insertCSS`/
 *    `removeCSS` fallback executes cleanly.
 * 7. Dynamic MV3 `chrome.scripting.getRegisteredContentScripts()` (`ctp-prepaint`,
 *    `ctp-adaptive`, `ctp-file-icons`, `ctp-curated-frames`) + live `GET_STYLE_CSS` for
 *    `github` & `youtube` in both Mocha (`#1e1e2e`) and Latte (`#eff1f5`).
 * 8. Dynamic `adaptive.js` zero-parse toggle & on-demand `ENSURE_ADAPTIVE_RUNTIME`:
 *    `adaptiveFallback=false` unregisters `ctp-adaptive`, open `/page-a` stays unthemed,
 *    and live `mode: 'adaptive'` rule injects `adaptive.js` on demand into the open tab.
 *
 * Run via:
 *   npx tsx tests/e2e-extension.ts
 */

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  CdpClient,
  findChromiumBinary,
  wait,
  type CdpTargetInfo,
} from './cdp-helpers';

const ROOT = process.cwd();
const DIST_CHROME = path.join(ROOT, 'dist', 'chrome');

function startFixtureServer(): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');

      if (url.pathname === '/scrollbars') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>E2E Scrollbars</title>
    <style>
      body { margin: 0; padding: 32px; min-height: 1600px; background: #ffffff; color: #111827; font-family: system-ui, sans-serif; }
      .carousel { width: 280px; height: 120px; overflow: scroll; background: #f1f5f9; border: 0; }
      .carousel::-webkit-scrollbar { display: none; }
      .carousel-inner { width: 900px; height: 420px; padding: 12px; }
    </style>
  </head>
  <body>
    <main>
      <h1>Scrollbar Verification</h1>
      <div class="carousel" id="hidden-carousel">
        <div class="carousel-inner">Scrollable carousel with hidden webkit scrollbar</div>
      </div>
    </main>
  </body>
</html>`);
        return;
      }

      if (url.pathname === '/csp-strict') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "style-src 'none'",
        });
        res.end(`<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>E2E Strict CSP</title>
    <style id="host-blocked-style">body { background: rgb(255, 0, 0) !important; }</style>
  </head>
  <body>
    <main id="csp-main">
      <h1>Strict CSP style-src none</h1>
      <p>Verifies theming &amp; MV3 scripting.insertCSS under style-src 'none'.</p>
    </main>
  </body>
</html>`);
        return;
      }

      const isPageB = url.pathname === '/page-b';
      const title = isPageB ? 'E2E Page B' : 'E2E Page A';
      const nextPath = isPageB ? '/page-a' : '/page-b';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>${title}</title>
    <style>
      body { margin: 0; padding: 32px; background: #ffffff; color: #111827; font-family: system-ui, sans-serif; }
      .card { max-width: 680px; margin: 0 auto; padding: 24px; background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 12px; }
    </style>
  </head>
  <body>
    <main class="card">
      <h1>${title}</h1>
      <p>Real-extension MV3 E2E verification page.</p>
      <a id="nav-next" href="${nextPath}">Go to ${nextPath}</a>
    </main>
  </body>
</html>`);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind E2E fixture server'));
        return;
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function launchChromeWithExtension(binary: string): Promise<{
  proc: ChildProcess;
  browserWsUrl: string;
  userDataDir: string;
  getStderr: () => string;
}> {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctp-e2e-ext-'));
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--enable-unsafe-extension-debugging',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    `--disable-extensions-except=${DIST_CHROME}`,
    `--load-extension=${DIST_CHROME}`,
    'about:blank',
  ];

  const proc = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const stderrChunks: string[] = [];
  const browserWsUrl = await new Promise<string>((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(
      () => reject(new Error(`Chrome launch timeout:\n${stderr}`)),
      20_000,
    );
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited prematurely (${String(code)}):\n${stderr}`));
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stderr += text;
      stderrChunks.push(text);
      const m = stderr.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/);
      if (m?.[1]) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
  });

  return { proc, browserWsUrl, userDataDir, getStderr: () => stderrChunks.join('') };
}

async function waitForExtensionServiceWorker(
  browserCdp: CdpClient,
  timeoutMs = 15_000,
): Promise<{ extensionId: string; targetId: string }> {
  const deadline = Date.now() + timeoutMs;
  const rejectedIds = new Set<string>();
  while (Date.now() < deadline) {
    const res = await browserCdp.send('Target.getTargets');
    const infos = (res.targetInfos as CdpTargetInfo[] | undefined) ?? [];
    for (const info of infos) {
      if (
        info.type === 'service_worker' &&
        typeof info.url === 'string' &&
        info.url.startsWith('chrome-extension://') &&
        info.url.endsWith('/background.js')
      ) {
        const hostMatch = info.url.match(/^chrome-extension:\/\/([^/]+)\//);
        const extId = hostMatch?.[1];
        if (!extId || !info.targetId || rejectedIds.has(extId)) {
          continue;
        }
        // Chrome 145+/159+ may run built-in component extensions with `/background.js`;
        // verify manifest name so we never attach to an unrelated component extension.
        let probeSessionId = '';
        try {
          const attached = await browserCdp.send('Target.attachToTarget', {
            targetId: info.targetId,
            flatten: true,
          });
          probeSessionId = String(attached.sessionId ?? '');
          const manifestName = await browserCdp.evaluate<string>(
            `String(chrome?.runtime?.getManifest?.()?.name ?? '')`,
            probeSessionId,
          );
          await browserCdp
            .send('Target.detachFromTarget', { sessionId: probeSessionId })
            .catch(() => {});
          if (manifestName === 'Catppuccin Web Theme') {
            return { extensionId: extId, targetId: info.targetId };
          }
          rejectedIds.add(extId);
        } catch {
          if (probeSessionId) {
            await browserCdp
              .send('Target.detachFromTarget', { sessionId: probeSessionId })
              .catch(() => {});
          }
        }
      }
    }
    await wait(150);
  }
  const finalTargets = await browserCdp.send('Target.getTargets');
  throw new Error(
    `Extension service worker (Catppuccin Web Theme background.js) not found within ${timeoutMs}ms. Targets: ${JSON.stringify(finalTargets)}`,
  );
}

async function waitUntil(
  fn: () => Promise<boolean>,
  timeoutMs: number,
  label: string,
  onTimeout?: () => Promise<string>,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await wait(100);
  }
  const detail = onTimeout
    ? await onTimeout().catch((err) => `diagnostic error: ${String(err)}`)
    : '';
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for: ${label}${detail ? ` (${detail})` : ''}`,
  );
}

interface AttachedPage {
  targetId: string;
  sessionId: string;
  consoleErrors: string[];
  pageErrors: string[];
}

async function attachToPageTarget(
  browserCdp: CdpClient,
  targetId: string,
  expectedUrl: string,
): Promise<AttachedPage> {
  const attached = await browserCdp.send('Target.attachToTarget', {
    targetId,
    flatten: true,
  });
  const sessionId = String(attached.sessionId ?? '');
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  browserCdp.on('Runtime.consoleAPICalled', (params, evSessionId) => {
    if (evSessionId && evSessionId !== sessionId) return;
    if (params.type === 'error') {
      const args = (params.args as Array<{ value?: unknown; description?: string }>) ?? [];
      consoleErrors.push(args.map((a) => String(a.value ?? a.description ?? '')).join(' '));
    }
  });
  browserCdp.on('Runtime.exceptionThrown', (params, evSessionId) => {
    if (evSessionId && evSessionId !== sessionId) return;
    const details = params.exceptionDetails as
      | { text?: string; exception?: { description?: string } }
      | undefined;
    pageErrors.push(details?.exception?.description ?? details?.text ?? 'Uncaught exception');
  });

  await browserCdp.send('Page.enable', {}, sessionId);
  await browserCdp.send('Runtime.enable', {}, sessionId);
  await waitUntil(
    async () =>
      browserCdp.evaluate<boolean>(
        `(() => {
          const href = String(location.href || '');
          const urlMatches = ${JSON.stringify(expectedUrl)} === 'about:blank'
            ? true
            : href !== 'about:blank' && href !== '';
          return urlMatches && document.readyState === 'complete';
        })()`,
        sessionId,
      ),
    10_000,
    `load ${expectedUrl}`,
    async () =>
      browserCdp.evaluate<string>(
        `JSON.stringify({ href: location.href, readyState: document.readyState, title: document.title })`,
        sessionId,
      ),
  );
  await wait(250);
  return { targetId, sessionId, consoleErrors, pageErrors };
}

async function openAttachedPage(
  browserCdp: CdpClient,
  url: string,
): Promise<AttachedPage> {
  const created = await browserCdp.send('Target.createTarget', { url });
  const targetId = String(created.targetId ?? '');
  return attachToPageTarget(browserCdp, targetId, url);
}

/**
 * Open an extension page (`options.html` or `popup.html`) via the live MV3
 * service worker's `chrome.tabs.create()` and attach to the committed `page`
 * target. This avoids Chrome 145+/RenderDocument CDP `Target.createTarget`
 * process-swap races on `chrome-extension://` URLs.
 */
async function openExtensionPage(
  browserCdp: CdpClient,
  swSessionId: string,
  url: string,
): Promise<AttachedPage> {
  const beforeRes = await browserCdp.send('Target.getTargets');
  const beforeIds = new Set(
    ((beforeRes.targetInfos as CdpTargetInfo[] | undefined) ?? [])
      .map((info) => info.targetId)
      .filter((id): id is string => Boolean(id)),
  );

  await browserCdp.evaluate(
    `(async () => chrome.tabs.create({ url: ${JSON.stringify(url)}, active: true }))()`,
    swSessionId,
  );

  let foundTargetId = '';
  await waitUntil(
    async () => {
      const res = await browserCdp.send('Target.getTargets');
      const infos = (res.targetInfos as CdpTargetInfo[] | undefined) ?? [];
      const match = infos.find(
        (info) =>
          info.type === 'page' &&
          typeof info.targetId === 'string' &&
          !beforeIds.has(info.targetId) &&
          typeof info.url === 'string' &&
          info.url.startsWith(url),
      );
      if (match?.targetId) {
        foundTargetId = match.targetId;
        return true;
      }
      return false;
    },
    10_000,
    `target for extension page ${url}`,
    async () => {
      const res = await browserCdp.send('Target.getTargets');
      return JSON.stringify(res.targetInfos);
    },
  );

  return attachToPageTarget(browserCdp, foundTargetId, url);
}

async function main(): Promise<void> {
  if (!fs.existsSync(path.join(DIST_CHROME, 'manifest.json'))) {
    throw new Error('dist/chrome/manifest.json missing — run npm run package first.');
  }

  const binary = findChromiumBinary({ requireFullChrome: true });
  if (!binary) {
    throw new Error('No full Chrome/Chromium binary found for --load-extension E2E verification.');
  }

  console.log(`[e2e-extension] Launching real Chromium with --load-extension=dist/chrome: ${binary}`);
  const { server, baseUrl } = await startFixtureServer();
  const { proc, browserWsUrl, userDataDir, getStderr } = await launchChromeWithExtension(binary);
  const browserCdp = await CdpClient.connect(browserWsUrl);

  try {
    // Discover real MV3 background service worker + extension ID
    const { extensionId, targetId: swTargetId } = await waitForExtensionServiceWorker(browserCdp);
    console.log(`[e2e-extension] Discovered extension SW: chrome-extension://${extensionId}/background.js`);

    const swAttach = await browserCdp.send('Target.attachToTarget', {
      targetId: swTargetId,
      flatten: true,
    });
    const swSessionId = String(swAttach.sessionId ?? '');
    const swErrors: string[] = [];
    browserCdp.on('Runtime.consoleAPICalled', (params, evSessionId) => {
      if (evSessionId !== swSessionId) return;
      if (params.type === 'error') {
        const args = (params.args as Array<{ value?: unknown; description?: string }>) ?? [];
        swErrors.push(args.map((a) => String(a.value ?? a.description ?? '')).join(' '));
      }
    });
    browserCdp.on('Runtime.exceptionThrown', (params, evSessionId) => {
      if (evSessionId !== swSessionId) return;
      const details = params.exceptionDetails as
        | { text?: string; exception?: { description?: string } }
        | undefined;
      swErrors.push(details?.exception?.description ?? details?.text ?? 'SW uncaught exception');
    });
    await browserCdp.send('Runtime.enable', {}, swSessionId);

    // -----------------------------------------------------------------------
    // Check 1: Real Options Page in Tab (verifies P0 #1 sender auth fix!)
    // -----------------------------------------------------------------------
    const optionsUrl = `chrome-extension://${extensionId}/ui/options/options.html`;
    const optPage = await openExtensionPage(browserCdp, swSessionId, optionsUrl);

    try {
      await waitUntil(
        async () =>
          browserCdp.evaluate<boolean>(
            `Boolean(document.querySelector('#opt-flavor-grid [data-flavor="latte"]') && document.querySelector('#opt-accent-grid [data-accent="blue"]'))`,
            optPage.sessionId,
          ),
        10_000,
        'Options controls rendered',
        async () => {
          const domDiag = await browserCdp.evaluate<string>(
            `JSON.stringify({
              href: location.href,
              readyState: document.readyState,
              title: document.title,
              bodyText: (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 300),
              hasRoot: Boolean(document.getElementById('options-root')),
              rootInert: Boolean(document.getElementById('options-root')?.inert),
              flavorHtml: document.getElementById('opt-flavor-grid')?.innerHTML?.slice(0, 120) ?? null,
              hasChromeRuntime: Boolean(globalThis.chrome?.runtime?.id),
              hasBrowserRuntime: Boolean(globalThis.browser?.runtime?.id),
            })`,
            optPage.sessionId,
          );
          return `dom=${domDiag}, consoleErrors=${JSON.stringify(optPage.consoleErrors)}, pageErrors=${JSON.stringify(optPage.pageErrors)}, swErrors=${JSON.stringify(swErrors)}, chromeStderr=${JSON.stringify(getStderr().slice(-1000))}`;
        },
      );

      // Click Latte + Blue in real Options tab
      await browserCdp.evaluate(
        `(() => {
          document.querySelector('#opt-flavor-grid [data-flavor="latte"]').click();
          document.querySelector('#opt-accent-grid [data-accent="blue"]').click();
        })()`,
        optPage.sessionId,
      );

      // Confirm persisted to chrome.storage.local (proving UPDATE_SETTINGS succeeded from options tab!)
      await waitUntil(
        async () =>
          browserCdp.evaluate<boolean>(
            `(async () => {
              const res = await chrome.storage.local.get('catppuccin_settings');
              const s = res.catppuccin_settings;
              return Boolean(s && s.flavor === 'latte' && s.accent === 'blue');
            })()`,
            swSessionId,
          ),
        5000,
        'Latte + Blue persisted in chrome.storage.local',
      );

      // Verify "Enable theme for all websites" lives in Websites tab and defaults to OFF
      await browserCdp.evaluate(
        `document.getElementById('tab-websites').click()`,
        optPage.sessionId,
      );
      await waitUntil(
        async () =>
          browserCdp.evaluate<boolean>(
            `(async () => {
              const toggle = document.getElementById('opt-adaptive-fallback');
              const view = document.getElementById('view-websites');
              const s = (await chrome.storage.local.get('catppuccin_settings')).catppuccin_settings;
              const scripts = await chrome.scripting.getRegisteredContentScripts();
              return Boolean(
                toggle && view && view.contains(toggle) && toggle.checked === false &&
                (!s || s.adaptiveFallback === false) &&
                !scripts.some((sc) => sc.id === 'ctp-adaptive')
              );
            })()`,
            optPage.sessionId,
          ),
        5000,
        'Default list-only mode: #opt-adaptive-fallback OFF in Websites tab and ctp-adaptive unregistered',
      );

      // Verify Check 1 finishes with Websites toggle enabling all-website theming for Checks 2–7
      await browserCdp.evaluate(
        `document.getElementById('opt-adaptive-fallback').click()`,
        optPage.sessionId,
      );
      await waitUntil(
        async () =>
          browserCdp.evaluate<boolean>(
            `(async () => {
              const s = (await chrome.storage.local.get('catppuccin_settings')).catppuccin_settings;
              const scripts = await chrome.scripting.getRegisteredContentScripts();
              return Boolean(s && s.adaptiveFallback === true && scripts.some((sc) => sc.id === 'ctp-adaptive'));
            })()`,
            swSessionId,
          ),
        5000,
        'Enabling #opt-adaptive-fallback persisted adaptiveFallback=true and registered ctp-adaptive',
      );
      await browserCdp.evaluate(
        `document.getElementById('tab-theme').click()`,
        optPage.sessionId,
      );

      // Confirm zero error toast shown on Options page
      const errorToast = await browserCdp.evaluate<string>(
        `(() => {
          const el = document.getElementById('options-toast');
          return el && el.classList.contains('ctp-toast--error') && el.classList.contains('is-visible')
            ? (el.textContent || '')
            : '';
        })()`,
        optPage.sessionId,
      );
      if (errorToast) {
        throw new Error(`Options save surfaced error toast: ${errorToast}`);
      }

      // Reload Options page and confirm Latte + Blue persisted cleanly in UI
      await browserCdp.send('Page.reload', {}, optPage.sessionId);
      await waitUntil(
        async () =>
          browserCdp.evaluate<boolean>(
            `document.readyState === 'complete' && document.documentElement.getAttribute('data-ctp-flavor') === 'latte' && document.documentElement.getAttribute('data-ctp-accent') === 'blue'`,
            optPage.sessionId,
          ),
        5000,
        'Reloaded Options page displays persisted Latte + Blue',
      );

      // Reset cleanly back to Mocha + Mauve for HTTP navigation check
      await browserCdp.evaluate(
        `(() => {
          document.querySelector('#opt-flavor-grid [data-flavor="mocha"]').click();
          document.querySelector('#opt-accent-grid [data-accent="mauve"]').click();
        })()`,
        optPage.sessionId,
      );
      await waitUntil(
        async () =>
          browserCdp.evaluate<boolean>(
            `(async () => {
              const res = await chrome.storage.local.get('catppuccin_settings');
              const s = res.catppuccin_settings;
              return Boolean(s && s.flavor === 'mocha' && s.accent === 'mauve');
            })()`,
            swSessionId,
          ),
        5000,
        'Mocha + Mauve restored in chrome.storage.local',
      );

      if (optPage.consoleErrors.length > 0 || optPage.pageErrors.length > 0) {
        throw new Error(
          `Options page errors: ${JSON.stringify({ consoleErrors: optPage.consoleErrors, pageErrors: optPage.pageErrors })}`,
        );
      }
      console.log('[PASS] Check 1 — Real Options Page (tab): Latte/Blue save -> reload persistence -> Mocha/Mauve restore (0 errors)');
    } finally {
      await browserCdp.send('Target.closeTarget', { targetId: optPage.targetId }).catch(() => {});
    }

    // -----------------------------------------------------------------------
    // Check 2: Real HTTP Page + 0 Host Storage + Trusted storage.session Warm Cache
    // -----------------------------------------------------------------------
    const httpPage = await openAttachedPage(browserCdp, `${baseUrl}/page-a`);

    try {
      await waitUntil(
        async () =>
          browserCdp.evaluate<boolean>(
            `Boolean(document.getElementById('ctp-ext-style') && document.documentElement.getAttribute('data-ctp-flavor') === 'mocha')`,
            httpPage.sessionId,
          ),
        5000,
        'Page A themed with Mocha #ctp-ext-style',
      );

      const pageAState = await browserCdp.evaluate<{
        flavor: string | null;
        styleBytes: number;
        localLen: number;
        sessionLen: number;
      }>(
        `(() => ({
          flavor: document.documentElement.getAttribute('data-ctp-flavor'),
          styleBytes: (document.getElementById('ctp-ext-style')?.textContent || '').length,
          localLen: localStorage.length,
          sessionLen: sessionStorage.length,
        }))()`,
        httpPage.sessionId,
      );

      if (pageAState.localLen !== 0 || pageAState.sessionLen !== 0) {
        throw new Error(
          `Host storage privacy invariant violated on /page-a: localStorage=${pageAState.localLen}, sessionStorage=${pageAState.sessionLen}`,
        );
      }

      // Curated-only warm-cache policy: wait past the idle write timer and confirm non-curated
      // adaptive 127.0.0.1 performs ZERO `SET_WARM_CACHE` writes into `chrome.storage.session`.
      await wait(350);
      const nonCuratedWarmKeys = await browserCdp.evaluate<string[]>(
        `(async () => {
          const all = await chrome.storage.session.get(null);
          return Object.keys(all).filter((k) => k.startsWith('ctp_warm_v2:http://127.0.0.1'));
        })()`,
        swSessionId,
      );
      if (nonCuratedWarmKeys.length !== 0) {
        throw new Error(
          `Curated-only warm-cache policy violated on non-curated 127.0.0.1: ${JSON.stringify(nonCuratedWarmKeys)}`,
        );
      }

      // Navigate via real link click from /page-a -> /page-b
      await browserCdp.evaluate(`document.getElementById('nav-next').click()`, httpPage.sessionId);
      await waitUntil(
        async () =>
          browserCdp.evaluate<boolean>(
            `location.pathname === '/page-b' && document.readyState === 'complete' && Boolean(document.getElementById('ctp-ext-style')) && document.documentElement.getAttribute('data-ctp-flavor') === 'mocha'`,
            httpPage.sessionId,
          ),
        5000,
        'Page B loaded and themed cleanly with Mocha',
      );

      const pageBState = await browserCdp.evaluate<{
        pathname: string;
        flavor: string | null;
        styleBytes: number;
        localLen: number;
        sessionLen: number;
      }>(
        `(() => ({
          pathname: location.pathname,
          flavor: document.documentElement.getAttribute('data-ctp-flavor'),
          styleBytes: (document.getElementById('ctp-ext-style')?.textContent || '').length,
          localLen: localStorage.length,
          sessionLen: sessionStorage.length,
        }))()`,
        httpPage.sessionId,
      );

      if (pageBState.localLen !== 0 || pageBState.sessionLen !== 0) {
        throw new Error(
          `Host storage privacy invariant violated on /page-b: localStorage=${pageBState.localLen}, sessionStorage=${pageBState.sessionLen}`,
        );
      }

      if (httpPage.consoleErrors.length > 0 || httpPage.pageErrors.length > 0) {
        throw new Error(
          `HTTP navigation page errors: ${JSON.stringify({ consoleErrors: httpPage.consoleErrors, pageErrors: httpPage.pageErrors })}`,
        );
      }

      console.log(
        `[PASS] Check 2 — Real HTTP /page-a -> /page-b: Mocha themed (${pageBState.styleBytes}B), hostStorage=0B, non-curated warmCacheKeys=0`,
      );
    } finally {
      await browserCdp.send('Target.closeTarget', { targetId: httpPage.targetId }).catch(() => {});
    }

    // -----------------------------------------------------------------------
    // Check 3: Warm-Cache Flavor-Switch Purge + Live Open-Tab & Per-Site Prepaint Yield
    // -----------------------------------------------------------------------
    const switchOptPage = await openExtensionPage(browserCdp, swSessionId, optionsUrl);
    const liveSwitchTab = await openAttachedPage(browserCdp, `${baseUrl}/page-b`);
    try {
      await waitUntil(
        async () =>
          browserCdp.evaluate<boolean>(
            `Boolean(document.querySelector('#opt-flavor-grid [data-flavor="latte"]'))`,
            switchOptPage.sessionId,
          ),
        5000,
        'Options flavor controls ready for flavor-switch purge check',
      );

      // Confirm already-open /page-b starts themed in Mocha (dark)
      await waitUntil(
        async () =>
          browserCdp.evaluate<boolean>(
            `document.documentElement.getAttribute('data-ctp-flavor') === 'mocha' && getComputedStyle(document.documentElement).backgroundColor === 'rgb(30, 30, 46)'`,
            liveSwitchTab.sessionId,
          ),
        5000,
        'Open /page-b initially painted in Mocha rgb(30, 30, 46)',
      );

      // Seed a real curated Mocha warm-cache entry (`github.com`) into trusted chrome.storage.session
      // so we verify the live background worker purges curated warm-cache entries on Mocha -> Latte.
      await browserCdp.evaluate(
        `(async () => {
          const key = 'ctp_warm_v2:https://github.com:default';
          await chrome.storage.session.set({
            [key]: {
              v: 2,
              extVersion: chrome.runtime.getManifest().version,
              hostname: 'github.com',
              enabled: true,
              flavor: 'mocha',
              accent: 'mauve',
              oledCrust: false,
              isDark: true,
              baseBg: '#1e1e2e',
              engine: 'curated',
              styleIds: ['github'],
              urlBucket: 'default',
              customCssHash: '',
              css: ':root{--ctp-base:#1e1e2e;}',
              savedAt: Date.now(),
            },
            'ctp_warm_v2:__index': [key],
          });
        })()`,
        swSessionId,
      );

      const hadMochaEntry = await browserCdp.evaluate<boolean>(
        `(async () => {
          const all = await chrome.storage.session.get('ctp_warm_v2:https://github.com:default');
          return all['ctp_warm_v2:https://github.com:default']?.flavor === 'mocha';
        })()`,
        swSessionId,
      );
      if (!hadMochaEntry) {
        throw new Error('Expected seeded curated Mocha entry in chrome.storage.session before flavor switch');
      }

      // Switch flavor to Latte via real Options tab -> MUST purge background storage.session warm cache!
      await browserCdp.evaluate(
        `document.querySelector('#opt-flavor-grid [data-flavor="latte"]').click()`,
        switchOptPage.sessionId,
      );
      await waitUntil(
        async () =>
          browserCdp.evaluate<boolean>(
            `(async () => {
              const local = await chrome.storage.local.get('catppuccin_settings');
              if (local.catppuccin_settings?.flavor !== 'latte') return false;
              const sess = await chrome.storage.session.get(null);
              const cachedWarmKeys = Object.keys(sess).filter(
                (k) => k.startsWith('ctp_warm_v2:') && k !== 'ctp_warm_v2:__settings_key'
              );
              return cachedWarmKeys.length === 0 || cachedWarmKeys.every((k) => {
                const v = sess[k];
                return k === 'ctp_warm_v2:__index' || (v?.entry?.flavor ?? v?.flavor) === 'latte';
              });
            })()`,
            swSessionId,
          ),
        5000,
        'Mocha -> Latte switch persisted and purged all Mocha ctp_warm_v2:* entries from storage.session',
      );

      // Already-open /page-b tab MUST hot-swap live to Latte rgb(239, 241, 245) + color-scheme: light
      // (proving prepaint/mocha.css yields via :not([data-ctp-flavor]) and never hijacks <html>!)
      await waitUntil(
        async () =>
          browserCdp.evaluate<boolean>(
            `document.documentElement.getAttribute('data-ctp-flavor') === 'latte' && getComputedStyle(document.documentElement).backgroundColor === 'rgb(239, 241, 245)' && getComputedStyle(document.documentElement).colorScheme === 'light'`,
            liveSwitchTab.sessionId,
          ),
        5000,
        'Already-open /page-b live-switched to Latte rgb(239, 241, 245) + color-scheme: light',
      );

      // Revisit previously warm-cached /page-b -> MUST mount Latte cleanly with 0 stale Mocha flash & 0 host storage!
      const lattePage = await openAttachedPage(browserCdp, `${baseUrl}/page-b`);
      try {
        await waitUntil(
          async () =>
            browserCdp.evaluate<boolean>(
              `Boolean(document.getElementById('ctp-ext-style')) && document.documentElement.getAttribute('data-ctp-flavor') === 'latte' && getComputedStyle(document.documentElement).backgroundColor === 'rgb(239, 241, 245)'`,
              lattePage.sessionId,
            ),
          5000,
          'Reloaded /page-b themed cleanly in Latte after warm-cache purge',
        );

        const latteState = await browserCdp.evaluate<{
          flavor: string | null;
          bg: string;
          colorScheme: string;
          styleBytes: number;
          localLen: number;
          sessionLen: number;
        }>(
          `(() => ({
            flavor: document.documentElement.getAttribute('data-ctp-flavor'),
            bg: getComputedStyle(document.documentElement).backgroundColor,
            colorScheme: getComputedStyle(document.documentElement).colorScheme,
            styleBytes: (document.getElementById('ctp-ext-style')?.textContent || '').length,
            localLen: localStorage.length,
            sessionLen: sessionStorage.length,
          }))()`,
          lattePage.sessionId,
        );
        if (
          latteState.flavor !== 'latte' ||
          latteState.bg !== 'rgb(239, 241, 245)' ||
          latteState.colorScheme !== 'light' ||
          latteState.styleBytes <= 0
        ) {
          throw new Error(`Unexpected Latte state on /page-b: ${JSON.stringify(latteState)}`);
        }
        if (latteState.localLen !== 0 || latteState.sessionLen !== 0) {
          throw new Error(
            `Host storage privacy invariant violated on Latte /page-b: local=${latteState.localLen}, session=${latteState.sessionLen}`,
          );
        }
        if (lattePage.consoleErrors.length > 0 || lattePage.pageErrors.length > 0) {
          throw new Error(
            `Latte /page-b errors: ${JSON.stringify({ consoleErrors: lattePage.consoleErrors, pageErrors: lattePage.pageErrors })}`,
          );
        }

        // Verify non-curated Latte /page-b wrote 0 warm-cache entries and no stale Mocha entries exist
        await wait(300);
        const remainingWarmKeys = await browserCdp.evaluate<string[]>(
          `(async () => {
            const all = await chrome.storage.session.get(null);
            return Object.keys(all).filter(
              (k) =>
                k.startsWith('ctp_warm_v2:') &&
                k !== 'ctp_warm_v2:__index' &&
                k !== 'ctp_warm_v2:__settings_key'
            );
          })()`,
          swSessionId,
        );
        if (remainingWarmKeys.length !== 0) {
          throw new Error(
            `Expected 0 warm-cache entries after Mocha->Latte purge on non-curated 127.0.0.1, got: ${JSON.stringify(remainingWarmKeys)}`,
          );
        }
      } finally {
        await browserCdp.send('Target.closeTarget', { targetId: lattePage.targetId }).catch(() => {});
      }

      // Restore Global Mocha + Mauve, then test fresh-load per-site Latte override on 127.0.0.1!
      await browserCdp.evaluate(
        `(() => {
          document.querySelector('#opt-flavor-grid [data-flavor="mocha"]').click();
          document.querySelector('#opt-accent-grid [data-accent="mauve"]').click();
        })()`,
        switchOptPage.sessionId,
      );
      await waitUntil(
        async () =>
          browserCdp.evaluate<boolean>(
            `(async () => {
              const res = await chrome.storage.local.get('catppuccin_settings');
              const s = res.catppuccin_settings;
              return Boolean(s && s.flavor === 'mocha' && s.accent === 'mauve');
            })()`,
            swSessionId,
          ),
        5000,
        'Global Mocha + Mauve restored before per-site override check',
      );

      // Upsert per-site Latte rule for 127.0.0.1 via real extension UPSERT_SITE_RULE IPC
      const upsertRes = await browserCdp.evaluate<{ ok: boolean; error?: string }>(
        `(async () => chrome.runtime.sendMessage({
          type: 'UPSERT_SITE_RULE',
          hostname: '127.0.0.1',
          rule: { hostname: '127.0.0.1', enabled: true, mode: 'auto', flavor: 'latte', accent: 'blue' }
        }))()`,
        switchOptPage.sessionId,
      );
      if (!upsertRes?.ok) {
        throw new Error(`UPSERT_SITE_RULE failed: ${JSON.stringify(upsertRes)}`);
      }

      const overridePage = await openAttachedPage(browserCdp, `${baseUrl}/page-b`);
      try {
        await waitUntil(
          async () =>
            browserCdp.evaluate<boolean>(
              `document.documentElement.getAttribute('data-ctp-flavor') === 'latte' && getComputedStyle(document.documentElement).backgroundColor === 'rgb(239, 241, 245)' && getComputedStyle(document.documentElement).colorScheme === 'light'`,
              overridePage.sessionId,
            ),
          5000,
          'Fresh /page-b with Global=Mocha + per-site Latte override renders rgb(239, 241, 245) + light',
        );
      } finally {
        await browserCdp.send('Target.closeTarget', { targetId: overridePage.targetId }).catch(() => {});
      }

      // Cleanly remove 127.0.0.1 override rule via REMOVE_SITE_RULE so subsequent checks see Global Mocha
      const removeRes = await browserCdp.evaluate<{ ok: boolean; error?: string }>(
        `(async () => chrome.runtime.sendMessage({
          type: 'REMOVE_SITE_RULE',
          hostname: '127.0.0.1'
        }))()`,
        switchOptPage.sessionId,
      );
      if (!removeRes?.ok) {
        throw new Error(`REMOVE_SITE_RULE failed: ${JSON.stringify(removeRes)}`);
      }

      console.log(
        '[PASS] Check 3 — Warm-Cache Purge, Live Open-Tab Mocha->Latte & Per-Site Latte Override: <html>=rgb(239, 241, 245) + color-scheme:light (prepaint yields cleanly, hostStorage=0B)',
      );
    } finally {
      await browserCdp.send('Target.closeTarget', { targetId: liveSwitchTab.targetId }).catch(() => {});
      await browserCdp.send('Target.closeTarget', { targetId: switchOptPage.targetId }).catch(() => {});
    }

    // -----------------------------------------------------------------------
    // Check 4: Real Popup Page
    // -----------------------------------------------------------------------
    const popupUrl = `chrome-extension://${extensionId}/ui/popup/popup.html`;
    const popupPage = await openExtensionPage(browserCdp, swSessionId, popupUrl);

    try {
      await waitUntil(
        async () =>
          browserCdp.evaluate<boolean>(
            `document.querySelectorAll('#flavor-grid [role="radio"]').length === 4 && document.querySelectorAll('#accent-grid [role="radio"]').length === 14`,
            popupPage.sessionId,
          ),
        5000,
        'Popup live controls rendered',
      );

      const popupState = await browserCdp.evaluate<{
        flavor: string | null;
        flavors: number;
        accents: number;
        globalChecked: boolean;
      }>(
        `(() => ({
          flavor: document.documentElement.getAttribute('data-ctp-flavor'),
          flavors: document.querySelectorAll('#flavor-grid [role="radio"]').length,
          accents: document.querySelectorAll('#accent-grid [role="radio"]').length,
          globalChecked: Boolean(document.getElementById('global-enabled-toggle')?.checked),
        }))()`,
        popupPage.sessionId,
      );

      if (popupState.flavor !== 'mocha' || !popupState.globalChecked) {
        throw new Error(`Unexpected real Popup state: ${JSON.stringify(popupState)}`);
      }
      if (popupPage.consoleErrors.length > 0 || popupPage.pageErrors.length > 0) {
        throw new Error(
          `Popup page errors: ${JSON.stringify({ consoleErrors: popupPage.consoleErrors, pageErrors: popupPage.pageErrors })}`,
        );
      }
      console.log(
        `[PASS] Check 4 — Real Popup Page: flavor=${popupState.flavor}, flavors=${popupState.flavors}, accents=${popupState.accents}, globalEnabled=${popupState.globalChecked} (0 errors)`,
      );

      // ---------------------------------------------------------------------
      // Check 5: Live Chromium Scrollbars (root themed, body/carousel auto, hidden ::-webkit-scrollbar preserved)
      // ---------------------------------------------------------------------
      const scrollPage = await openAttachedPage(browserCdp, `${baseUrl}/scrollbars`);
      try {
        await waitUntil(
          async () =>
            browserCdp.evaluate<boolean>(
              `Boolean(document.getElementById('ctp-ext-style')) && document.documentElement.getAttribute('data-ctp-flavor') === 'mocha'`,
              scrollPage.sessionId,
            ),
          5000,
          'Scrollbars page themed in Mocha',
        );

        const scrollState = await browserCdp.evaluate<{
          rootScrollbarColor: string;
          bodyScrollbarColor: string;
          carouselScrollbarColor: string;
          carouselGutterPx: number;
        }>(
          `(() => {
            const carousel = document.getElementById('hidden-carousel');
            return {
              rootScrollbarColor: getComputedStyle(document.documentElement).scrollbarColor,
              bodyScrollbarColor: getComputedStyle(document.body).scrollbarColor,
              carouselScrollbarColor: getComputedStyle(carousel).scrollbarColor,
              carouselGutterPx: carousel.offsetWidth - carousel.clientWidth,
            };
          })()`,
          scrollPage.sessionId,
        );

        if (
          !scrollState.rootScrollbarColor ||
          scrollState.rootScrollbarColor === 'auto' ||
          !scrollState.rootScrollbarColor.includes('rgb(69, 71, 90)') ||
          !scrollState.rootScrollbarColor.includes('rgb(24, 24, 37)')
        ) {
          throw new Error(
            `Expected Mocha root scrollbar-color (rgb(69, 71, 90) rgb(24, 24, 37)), got: ${JSON.stringify(scrollState)}`,
          );
        }
        if (scrollState.bodyScrollbarColor !== 'auto') {
          throw new Error(
            `Expected body scrollbar-color to reset to 'auto' in Chromium, got: ${JSON.stringify(scrollState)}`,
          );
        }
        if (scrollState.carouselScrollbarColor !== 'auto') {
          throw new Error(
            `Expected nested .carousel scrollbar-color to inherit 'auto', got: ${JSON.stringify(scrollState)}`,
          );
        }
        if (scrollState.carouselGutterPx !== 0) {
          throw new Error(
            `Expected .carousel::-webkit-scrollbar{display:none} gutter === 0px, got ${scrollState.carouselGutterPx}px`,
          );
        }
        if (scrollPage.consoleErrors.length > 0 || scrollPage.pageErrors.length > 0) {
          throw new Error(
            `Scrollbars page errors: ${JSON.stringify({ consoleErrors: scrollPage.consoleErrors, pageErrors: scrollPage.pageErrors })}`,
          );
        }
        console.log(
          `[PASS] Check 5 — Live Chromium Scrollbars: root="${scrollState.rootScrollbarColor}", body="${scrollState.bodyScrollbarColor}", carouselGutter=${scrollState.carouselGutterPx}px`,
        );
      } finally {
        await browserCdp.send('Target.closeTarget', { targetId: scrollPage.targetId }).catch(() => {});
      }

      // ---------------------------------------------------------------------
      // Check 6: Strict CSP `style-src 'none'` Theming + Live `scripting.insertCSS` Fallback API
      // ---------------------------------------------------------------------
      const cspPage = await openAttachedPage(browserCdp, `${baseUrl}/csp-strict`);
      try {
        await waitUntil(
          async () =>
            browserCdp.evaluate<boolean>(
              `document.documentElement.getAttribute('data-ctp-flavor') === 'mocha' && getComputedStyle(document.body).backgroundColor === 'rgb(30, 30, 46)'`,
              cspPage.sessionId,
            ),
          6000,
          'Strict CSP page themed to Mocha rgb(30, 30, 46)',
        );

        const cspState = await browserCdp.evaluate<{
          hostStyleBlocked: boolean;
          hasInlineStyle: boolean;
          flavor: string | null;
          bodyBg: string;
        }>(
          `(() => {
            const hostStyle = document.getElementById('host-blocked-style');
            let hostStyleBlocked = true;
            try {
              hostStyleBlocked = !hostStyle || !hostStyle.sheet || hostStyle.sheet.cssRules.length === 0;
            } catch {
              hostStyleBlocked = true;
            }
            return {
              hostStyleBlocked,
              hasInlineStyle: Boolean(document.getElementById('ctp-ext-style')),
              flavor: document.documentElement.getAttribute('data-ctp-flavor'),
              bodyBg: getComputedStyle(document.body).backgroundColor,
            };
          })()`,
          cspPage.sessionId,
        );

        if (!cspState.hostStyleBlocked) {
          throw new Error(
            `Expected HTTP Content-Security-Policy: style-src 'none' to block host <style>, got: ${JSON.stringify(cspState)}`,
          );
        }
        if (cspState.bodyBg !== 'rgb(30, 30, 46)') {
          throw new Error(
            `Expected Mocha body background rgb(30, 30, 46) under style-src 'none', got: ${JSON.stringify(cspState)}`,
          );
        }

        // Also exercise real MV3 `chrome.scripting.insertCSS` + `removeCSS` on this exact strict-CSP tab
        // (verifying the browser-level fallback path used whenever inline `<style>` is blocked, e.g. Firefox MV3)
        const cspFallbackCss = '#csp-main { border-top: 3px solid rgb(203, 166, 247) !important; }';
        const cspTabId = await browserCdp.evaluate<number | null>(
          `(async () => {
            const tabs = await chrome.tabs.query({ url: ${JSON.stringify(`${baseUrl}/csp-strict`)} });
            return tabs[0]?.id ?? null;
          })()`,
          swSessionId,
        );
        if (cspTabId === null) {
          throw new Error('Could not resolve strict-CSP tab id from chrome.tabs.query');
        }
        await browserCdp.evaluate(
          `(async () => chrome.scripting.insertCSS({ target: { tabId: ${cspTabId}, frameIds: [0] }, css: ${JSON.stringify(cspFallbackCss)}, origin: 'AUTHOR' }))()`,
          swSessionId,
        );
        const insertedBorderColor = await browserCdp.evaluate<string>(
          `getComputedStyle(document.getElementById('csp-main')).borderTopColor`,
          cspPage.sessionId,
        );
        if (insertedBorderColor !== 'rgb(203, 166, 247)') {
          throw new Error(
            `Expected chrome.scripting.insertCSS fallback to apply rgb(203, 166, 247) under style-src 'none', got "${insertedBorderColor}"`,
          );
        }
        await browserCdp.evaluate(
          `(async () => chrome.scripting.removeCSS({ target: { tabId: ${cspTabId}, frameIds: [0] }, css: ${JSON.stringify(cspFallbackCss)}, origin: 'AUTHOR' }))()`,
          swSessionId,
        );
        const removedBorderWidth = await browserCdp.evaluate<string>(
          `getComputedStyle(document.getElementById('csp-main')).borderTopWidth`,
          cspPage.sessionId,
        );
        if (removedBorderWidth !== '0px') {
          throw new Error(
            `Expected chrome.scripting.removeCSS to revert fallback CSS cleanly, got borderTopWidth="${removedBorderWidth}"`,
          );
        }

        if (cspPage.pageErrors.length > 0) {
          throw new Error(`Strict CSP page uncaught errors: ${JSON.stringify(cspPage.pageErrors)}`);
        }
        console.log(
          `[PASS] Check 6 — Strict CSP (style-src 'none'): hostInlineBlocked=${cspState.hostStyleBlocked}, bodyBg=${cspState.bodyBg}, insertCSS+removeCSS fallback verified (0 pageErrors)`,
        );
      } finally {
        await browserCdp.send('Target.closeTarget', { targetId: cspPage.targetId }).catch(() => {});
      }

      // ---------------------------------------------------------------------
      // Check 7: Live MV3 Dynamic Registered Content Scripts + Curated GET_STYLE_CSS
      // ---------------------------------------------------------------------
      const registeredScripts = await browserCdp.evaluate<
        Array<{
          id: string;
          allFrames?: boolean;
          runAt?: string;
          css?: string[];
          js?: string[];
          matches?: string[];
        }>
      >(
        `(async () => chrome.scripting.getRegisteredContentScripts())()`,
        swSessionId,
      );
      const scriptById = new Map(registeredScripts.map((s) => [s.id, s]));
      for (const requiredId of [
        'ctp-prepaint',
        'ctp-adaptive',
        'ctp-file-icons',
        'ctp-curated-frames',
      ]) {
        if (!scriptById.has(requiredId)) {
          throw new Error(
            `Missing dynamic registered content script "${requiredId}". Registered: ${JSON.stringify(registeredScripts.map((s) => s.id))}`,
          );
        }
      }
      const adaptiveScript = scriptById.get('ctp-adaptive')!;
      if (
        adaptiveScript.runAt !== 'document_start' ||
        adaptiveScript.allFrames !== false ||
        !(adaptiveScript.js ?? []).includes('adaptive.js')
      ) {
        throw new Error(`Unexpected ctp-adaptive registration: ${JSON.stringify(adaptiveScript)}`);
      }
      const prepaintScript = scriptById.get('ctp-prepaint')!;
      if (
        prepaintScript.runAt !== 'document_start' ||
        prepaintScript.allFrames !== false ||
        !(prepaintScript.css ?? []).includes('prepaint/mocha.css')
      ) {
        throw new Error(`Unexpected ctp-prepaint registration: ${JSON.stringify(prepaintScript)}`);
      }
      const fileIconsScript = scriptById.get('ctp-file-icons')!;
      if (!(fileIconsScript.js ?? []).includes('file-icons.js')) {
        throw new Error(`Unexpected ctp-file-icons registration: ${JSON.stringify(fileIconsScript)}`);
      }
      const curatedFramesScript = scriptById.get('ctp-curated-frames')!;
      if (
        curatedFramesScript.allFrames !== true ||
        !(curatedFramesScript.js ?? []).includes('content.js') ||
        (curatedFramesScript.matches ?? []).length === 0
      ) {
        throw new Error(
          `Unexpected ctp-curated-frames registration: ${JSON.stringify(curatedFramesScript)}`,
        );
      }

      // Invoke real live GET_STYLE_CSS through the MV3 SW for github & youtube in Mocha and Latte
      const curatedChecks = await browserCdp.evaluate<
        Array<{
          siteId: string;
          flavor: string;
          ok: boolean;
          bytes: number;
          hasExpectedBase: boolean;
          error?: string;
        }>
      >(
        `(async () => {
          const targets = [
            { siteId: 'github', url: 'https://github.com/', flavor: 'mocha', accent: 'mauve', expectedBase: '#1e1e2e' },
            { siteId: 'github', url: 'https://github.com/', flavor: 'latte', accent: 'blue', expectedBase: '#eff1f5' },
            { siteId: 'youtube', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', flavor: 'mocha', accent: 'mauve', expectedBase: '#1e1e2e' },
            { siteId: 'youtube', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', flavor: 'latte', accent: 'blue', expectedBase: '#eff1f5' },
          ];
          const results = [];
          for (const t of targets) {
            const res = await chrome.runtime.sendMessage({
              type: 'GET_STYLE_CSS',
              styleIds: [t.siteId],
              url: t.url,
              flavor: t.flavor,
              accent: t.accent,
              oledCrust: false,
            });
            const css = typeof res?.css === 'string' ? res.css : '';
            results.push({
              siteId: t.siteId,
              flavor: t.flavor,
              ok: Boolean(res?.ok),
              bytes: css.length,
              hasExpectedBase: css.toLowerCase().includes(t.expectedBase),
              error: res?.error,
            });
          }
          return results;
        })()`,
        popupPage.sessionId,
      );

      for (const check of curatedChecks) {
        if (!check.ok || check.bytes < 500 || !check.hasExpectedBase) {
          throw new Error(`Live GET_STYLE_CSS check failed: ${JSON.stringify(check)}`);
        }
      }

      console.log(
        `[PASS] Check 7 — Dynamic MV3 Scripts & Live Curated GET_STYLE_CSS: scripts=[${Array.from(scriptById.keys()).join(', ')}], curated=${curatedChecks.map((c) => `${c.siteId}/${c.flavor}:${c.bytes}B`).join(', ')}`,
      );

      // ---------------------------------------------------------------------
      // Check 8: Dynamic `adaptive.js` Zero-Parse Toggle & On-Demand `ENSURE_ADAPTIVE_RUNTIME`
      // ---------------------------------------------------------------------
      const disableAdaptiveRes = await browserCdp.evaluate<{ ok: boolean; error?: string }>(
        `(async () => chrome.runtime.sendMessage({
          type: 'UPDATE_SETTINGS',
          patch: { adaptiveFallback: false }
        }))()`,
        popupPage.sessionId,
      );
      if (!disableAdaptiveRes?.ok) {
        throw new Error(`Disabling adaptiveFallback failed: ${JSON.stringify(disableAdaptiveRes)}`);
      }

      // Confirm `ctp-adaptive` unregisters when adaptiveFallback=false (0 bytes parsed on unadapted pages)
      await waitUntil(
        async () =>
          browserCdp.evaluate<boolean>(
            `(async () => {
              const list = await chrome.scripting.getRegisteredContentScripts();
              return !list.some((s) => s.id === 'ctp-adaptive');
            })()`,
            swSessionId,
          ),
        5000,
        'ctp-adaptive unregistered when adaptiveFallback=false',
      );

      const onDemandPage = await openAttachedPage(browserCdp, `${baseUrl}/page-a`);
      try {
        await wait(250);
        const beforeState = await browserCdp.evaluate<{
          hasAdaptiveStyle: boolean;
          flavor: string | null;
        }>(
          `(() => ({
            hasAdaptiveStyle: Boolean(document.getElementById('ctp-ext-style')),
            flavor: document.documentElement.getAttribute('data-ctp-flavor'),
          }))()`,
          onDemandPage.sessionId,
        );
        if (beforeState.hasAdaptiveStyle || beforeState.flavor !== null) {
          throw new Error(
            `Expected unadapted /page-a to stay unthemed when adaptiveFallback=false, got: ${JSON.stringify(beforeState)}`,
          );
        }

        // Enable per-site Auto-theme (`mode: 'adaptive'`) for 127.0.0.1 live -> MUST trigger on-demand
        // `ENSURE_ADAPTIVE_RUNTIME` injection of `adaptive.js` into the ALREADY-OPEN tab!
        const enableOnDemandRes = await browserCdp.evaluate<{ ok: boolean; error?: string }>(
          `(async () => chrome.runtime.sendMessage({
            type: 'UPSERT_SITE_RULE',
            hostname: '127.0.0.1',
            rule: { hostname: '127.0.0.1', enabled: true, mode: 'adaptive' }
          }))()`,
          popupPage.sessionId,
        );
        if (!enableOnDemandRes?.ok) {
          throw new Error(`UPSERT_SITE_RULE adaptive failed: ${JSON.stringify(enableOnDemandRes)}`);
        }

        await waitUntil(
          async () =>
            browserCdp.evaluate<boolean>(
              `document.documentElement.getAttribute('data-ctp-engine') === 'adaptive' && document.documentElement.getAttribute('data-ctp-flavor') === 'mocha' && getComputedStyle(document.body).backgroundColor === 'rgb(30, 30, 46)'`,
              onDemandPage.sessionId,
            ),
          6000,
          'Already-open /page-a injected adaptive.js on demand via ENSURE_ADAPTIVE_RUNTIME and themed Mocha',
        );

        if (onDemandPage.consoleErrors.length > 0 || onDemandPage.pageErrors.length > 0) {
          throw new Error(
            `On-demand adaptive page errors: ${JSON.stringify({ consoleErrors: onDemandPage.consoleErrors, pageErrors: onDemandPage.pageErrors })}`,
          );
        }
        console.log(
          '[PASS] Check 8 — Dynamic adaptive.js Zero-Parse & On-Demand ENSURE_ADAPTIVE_RUNTIME: unregistered when adaptiveFallback=false, live-injected into open tab on mode=adaptive (0 errors)',
        );
      } finally {
        await browserCdp.send('Target.closeTarget', { targetId: onDemandPage.targetId }).catch(() => {});
        await browserCdp
          .evaluate(
            `(async () => {
              await chrome.runtime.sendMessage({ type: 'REMOVE_SITE_RULE', hostname: '127.0.0.1' });
              await chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', patch: { adaptiveFallback: false } });
            })()`,
            popupPage.sessionId,
          )
          .catch(() => {});
      }
    } finally {
      await browserCdp.send('Target.closeTarget', { targetId: popupPage.targetId }).catch(() => {});
    }

    console.log('\nReal-extension E2E verification PASSED (8/8 live Chromium MV3 checks).');
  } finally {
    browserCdp.close();
    const exitPromise = new Promise<void>((resolve) => {
      if (proc.exitCode !== null) {
        resolve();
        return;
      }
      proc.once('exit', () => resolve());
      setTimeout(resolve, 2000);
    });
    proc.kill('SIGTERM');
    await exitPromise;
    server.close();
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Ignore transient OS temp cleanup locks
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
