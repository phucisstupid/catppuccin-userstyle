/**
 * Real-Extension Headless Firefox MV3 E2E Verification (W3C WebDriver BiDi).
 *
 * Zero external dependencies — connects directly to Firefox's built-in
 * `--remote-debugging-port` WebDriver BiDi endpoint, installs `dist/firefox` via
 * `webExtension.install`, and verifies end-to-end across 5 live Firefox MV3 checks:
 * 1. Real Firefox MV3 optional host-permissions consent flow (NO `extension-preferences.json`
 *    pre-grant!): opens `/page-a` unthemed while ungranted, verifies `#host-permission-banner`
 *    is visible in Options, clicks `#grant-host-permission-btn` via BiDi `script.evaluate`
 *    with `userActivation: true`, confirms banner hides AND the ALREADY-OPEN `/page-a` tab
 *    gets themed automatically via `browser.permissions.onAdded` -> `injectContentIntoOpenTabs()`.
 * 2. Real Firefox Options page (`moz-extension://<uuid>/ui/options/options.html`):
 *    changing flavor -> Latte and accent -> Blue persists to `browser.storage.local`
 *    (fail-closed own-extension sender check), survives reload, and restores Mocha/Mauve.
 * 3. Real HTTP page navigation (`/page-a` -> `/page-b`): `#ctp-ext-style` mounts cleanly
 *    (no Firefox Xray `adoptedStyleSheets` breakage) with `data-ctp-flavor="mocha"`,
 *    `rgb(30, 30, 46)` body background, 0 bytes in host `localStorage`/`sessionStorage`,
 *    0 `ctp_warm_v2:http://127.0.0.1*` writes (curated-only warm-cache policy), and live
 *    curated `browser.storage.session` warm-cache purge on flavor switch.
 * 4. Firefox MV3 dynamic `browser.scripting.getRegisteredContentScripts()` (`ctp-prepaint`,
 *    `ctp-adaptive`, `ctp-file-icons`, `ctp-curated-frames` — proving empty `excludeMatches`
 *    omission works in real Firefox MV3) + live curated `GET_STYLE_CSS` for `github` & `youtube`.
 * 5. Real Firefox Popup page (`moz-extension://<uuid>/ui/popup/popup.html`): renders live
 *    4-flavor / 14-accent controls cleanly in Mocha.
 *
 * Run via:
 *   FIREFOX_BIN=/path/to/firefox npx tsx tests/e2e-firefox.ts
 */

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { wait } from './cdp-helpers';

const ROOT = process.cwd();
const DIST_FIREFOX = path.join(ROOT, 'dist', 'firefox');
const GECKO_EXTENSION_ID = 'catppuccin-web-theme@catppuccin.ext';
const FIXED_EXTENSION_UUID = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';

interface BiDiResponse {
  id?: number;
  type?: 'success' | 'error' | 'event';
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: string;
  message?: string;
}

function findFirefoxBinary(): string | null {
  const candidates: string[] = [];
  if (process.env.FIREFOX_BIN && process.env.FIREFOX_BIN.trim()) {
    candidates.push(process.env.FIREFOX_BIN.trim());
  }

  const home = os.homedir();
  const playwrightCaches = [
    path.join(home, 'Library', 'Caches', 'ms-playwright'),
    path.join(home, '.cache', 'ms-playwright'),
  ];
  for (const cacheDir of playwrightCaches) {
    if (!fs.existsSync(cacheDir)) continue;
    for (const entry of fs.readdirSync(cacheDir).sort().reverse()) {
      if (!entry.startsWith('firefox-')) continue;
      candidates.push(
        path.join(cacheDir, entry, 'firefox', 'Nightly.app', 'Contents', 'MacOS', 'firefox'),
        path.join(cacheDir, entry, 'firefox', 'firefox'),
      );
    }
  }

  candidates.push(
    '/Applications/Firefox.app/Contents/MacOS/firefox',
    '/Applications/Firefox Developer Edition.app/Contents/MacOS/firefox',
    '/Applications/Firefox Nightly.app/Contents/MacOS/firefox',
    '/usr/bin/firefox',
    '/usr/bin/firefox-esr',
    '/usr/local/bin/firefox',
    '/snap/bin/firefox',
  );

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

class BiDiClient {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    {
      resolve: (val: Record<string, unknown>) => void;
      reject: (err: Error) => void;
    }
  >();
  private readonly listeners = new Map<
    string,
    Array<(params: Record<string, unknown>) => void>
  >();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (evt) => {
      const text = typeof evt.data === 'string' ? evt.data : String(evt.data);
      const msg = JSON.parse(text) as BiDiResponse;
      if (msg.id !== undefined) {
        const handler = this.pending.get(msg.id);
        if (handler) {
          this.pending.delete(msg.id);
          if (msg.type === 'error' || msg.error) {
            handler.reject(
              new Error(`BiDi ${msg.error ?? 'error'}: ${msg.message ?? 'Unknown error'}`),
            );
          } else {
            handler.resolve(msg.result ?? {});
          }
        }
      } else if (msg.type === 'event' && msg.method) {
        for (const fn of this.listeners.get(msg.method) ?? []) {
          fn(msg.params ?? {});
        }
      }
    });
  }

  public on(
    method: string,
    fn: (params: Record<string, unknown>) => void,
  ): void {
    const list = this.listeners.get(method) ?? [];
    list.push(fn);
    this.listeners.set(method, list);
  }

  public static connect(wsUrl: string): Promise<BiDiClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      ws.addEventListener('open', () => resolve(new BiDiClient(ws)));
      ws.addEventListener('error', (err) =>
        reject(new Error(`BiDi WebSocket error: ${String(err)}`)),
      );
    });
  }

  public send(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /**
   * Evaluate a JS expression inside a BiDi browsing context and return a JSON-parsed result.
   * Wrapping in `JSON.stringify` keeps BiDi RemoteValue decoding 100% deterministic.
   */
  public async evaluateJson<T>(
    context: string,
    expression: string,
    options: { userActivation?: boolean } = {},
  ): Promise<T> {
    const wrapped = `(async () => JSON.stringify(await (${expression})))()`;
    const res = await this.send('script.evaluate', {
      expression: wrapped,
      target: { context },
      awaitPromise: true,
      ...(options.userActivation ? { userActivation: true } : {}),
    });
    if (res.type === 'exception') {
      const details = res.exceptionDetails as { text?: string } | undefined;
      throw new Error(details?.text ?? `BiDi script exception: ${JSON.stringify(res)}`);
    }
    const remote = res.result as { type?: string; value?: unknown } | undefined;
    if (!remote || remote.type !== 'string' || typeof remote.value !== 'string') {
      return undefined as T;
    }
    return JSON.parse(remote.value) as T;
  }

  /**
   * Evaluate a purely synchronous JS expression with transient `userActivation: true`
   * (used for user-gesture-gated APIs such as Firefox MV3 `browser.permissions.request()`).
   */
  public async evaluateUserActivatedSync(
    context: string,
    expression: string,
  ): Promise<void> {
    const res = await this.send('script.evaluate', {
      expression,
      target: { context },
      awaitPromise: false,
      userActivation: true,
    });
    if (res.type === 'exception') {
      const details = res.exceptionDetails as { text?: string } | undefined;
      throw new Error(details?.text ?? `BiDi user-activated script exception: ${JSON.stringify(res)}`);
    }
  }

  public close(): void {
    this.ws.close();
  }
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
    await wait(120);
  }
  const detail = onTimeout
    ? await onTimeout().catch((err) => `diagnostic error: ${String(err)}`)
    : '';
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for: ${label}${detail ? ` (${detail})` : ''}`,
  );
}

interface BiDiContextTreeNode {
  context?: string;
  url?: string;
  children?: BiDiContextTreeNode[];
}

interface BiDiRealmInfo {
  realm?: string;
  origin?: string;
  type?: string;
  context?: string;
}

function collectTopLevelContexts(
  treeResult: Record<string, unknown>,
): Array<{ context: string; url: string }> {
  const nodes = (treeResult.contexts as BiDiContextTreeNode[] | undefined) ?? [];
  return nodes
    .filter((n): n is { context: string; url?: string } => typeof n.context === 'string')
    .map((n) => ({ context: n.context, url: String(n.url ?? '') }));
}

/**
 * Open a `moz-extension://` page cleanly across both Firefox 140 ESR and
 * Firefox latest (145+/162+), where `browsingContext.navigate` to
 * `moz-extension://` may be restricted in standard content contexts.
 *
 * Strategy:
 * 1. Try standard `browsingContext.create` + `browsingContext.navigate` (fast path).
 * 2. If Firefox rejects `moz-extension://` navigation (`unsupported operation` /
 *    `not allowed in this context`), locate an active extension realm via
 *    `script.getRealms` (e.g. MV3 background event page or an already-open
 *    extension tab) and open the tab natively via `browser.tabs.create({ url })`.
 */
async function openExtensionTab(
  bidi: BiDiClient,
  extOrigin: string,
  relPath: string,
): Promise<string> {
  const url = `${extOrigin}/${relPath}`;
  const created = await bidi.send('browsingContext.create', { type: 'tab' });
  const ctx = String(created.context ?? '');

  try {
    await bidi.send('browsingContext.navigate', {
      context: ctx,
      url,
      wait: 'complete',
    });
    return ctx;
  } catch (navErr) {
    const message = navErr instanceof Error ? navErr.message : String(navErr);
    if (!/not allowed in this context|unsupported operation/i.test(message)) {
      throw navErr;
    }
    await bidi.send('browsingContext.close', { context: ctx }).catch(() => {});

    const beforeTree = await bidi.send('browsingContext.getTree', {});
    const beforeIds = new Set(collectTopLevelContexts(beforeTree).map((c) => c.context));

    // Find an active realm belonging to our extension (background event page or open extension tab)
    let extRealmId = '';
    await waitUntil(
      async () => {
        const realmsRes = await bidi.send('script.getRealms', {});
        const realms = (realmsRes.realms as BiDiRealmInfo[] | undefined) ?? [];
        const match = realms.find(
          (r) => typeof r.realm === 'string' && r.origin === extOrigin,
        );
        if (match?.realm) {
          extRealmId = match.realm;
          return true;
        }
        return false;
      },
      10_000,
      `extension realm for ${extOrigin}`,
      async () => {
        const realmsRes = await bidi.send('script.getRealms', {});
        return JSON.stringify(realmsRes.realms);
      },
    );

    const openRes = await bidi.send('script.evaluate', {
      expression: `(async () => {
        const tab = await browser.tabs.create({ url: ${JSON.stringify(url)}, active: true });
        return tab?.id ?? -1;
      })()`,
      target: { realm: extRealmId },
      awaitPromise: true,
    });
    if (openRes.type === 'exception') {
      const details = openRes.exceptionDetails as { text?: string } | undefined;
      throw new Error(
        `Failed to open extension tab ${url} via browser.tabs.create: ${details?.text ?? JSON.stringify(openRes)}`,
      );
    }

    let openedCtx = '';
    await waitUntil(
      async () => {
        const tree = await bidi.send('browsingContext.getTree', {});
        const contexts = collectTopLevelContexts(tree);
        const match = contexts.find(
          (c) => !beforeIds.has(c.context) && c.url.startsWith(url),
        );
        if (match) {
          openedCtx = match.context;
          return true;
        }
        return false;
      },
      10_000,
      `browsingContext for ${url} via browser.tabs.create`,
      async () => {
        const tree = await bidi.send('browsingContext.getTree', {});
        return JSON.stringify(collectTopLevelContexts(tree));
      },
    );

    await waitUntil(
      () =>
        bidi.evaluateJson<boolean>(
          openedCtx,
          `location.href.startsWith(${JSON.stringify(url)}) && document.readyState === 'complete'`,
        ),
      10_000,
      `${url} readyState === 'complete'`,
    );
    return openedCtx;
  }
}

function isPrivilegedScopeBiDiError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /not allowed in this context|unsupported operation|privileged scope/i.test(message);
}

async function reloadExtensionTab(
  bidi: BiDiClient,
  ctx: string,
): Promise<void> {
  try {
    await bidi.send('browsingContext.reload', { context: ctx, wait: 'complete' });
    return;
  } catch (err) {
    if (!isPrivilegedScopeBiDiError(err)) {
      throw err;
    }
  }

  await bidi.evaluateJson<boolean>(
    ctx,
    `(() => { window.__ctpPreReloadToken = 1; location.reload(); return true; })()`,
  );
  await waitUntil(
    async () => {
      try {
        return await bidi.evaluateJson<boolean>(
          ctx,
          `window.__ctpPreReloadToken === undefined && document.readyState === 'complete'`,
        );
      } catch {
        return false;
      }
    },
    10_000,
    'extension tab reload complete',
  );
}

/**
 * Click a DOM element using a real trusted WebDriver BiDi pointer action
 * (activates the tab first so Gecko runs with real `isHandlingUserInput`
 * for `browser.permissions.request()`).
 */
async function performTrustedClick(
  bidi: BiDiClient,
  ctx: string,
  selector: string,
): Promise<void> {
  try {
    await bidi.send('browsingContext.activate', { context: ctx });
  } catch (err) {
    if (!isPrivilegedScopeBiDiError(err)) {
      throw err;
    }
    await bidi.evaluateJson<boolean>(
      ctx,
      `(async () => {
        const tab = await browser.tabs.getCurrent();
        if (tab && typeof tab.id === 'number') {
          await browser.tabs.update(tab.id, { active: true });
        }
        return true;
      })()`,
    );
  }
  const center = await bidi.evaluateJson<{ x: number; y: number; width: number; height: number }>(
    ctx,
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) throw new Error('Missing element ' + ${JSON.stringify(selector)});
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      return {
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2),
        width: Math.round(r.width),
        height: Math.round(r.height),
      };
    })()`,
  );
  if (center.width <= 0 || center.height <= 0) {
    throw new Error(`Element ${selector} is not visible for trusted click: ${JSON.stringify(center)}`);
  }

  try {
    await bidi.send('input.performActions', {
      context: ctx,
      actions: [
        {
          type: 'pointer',
          id: 'mouse',
          parameters: { pointerType: 'mouse' },
          actions: [
            { type: 'pointerMove', origin: 'viewport', x: center.x, y: center.y },
            { type: 'pointerDown', button: 0 },
            { type: 'pointerUp', button: 0 },
          ],
        },
      ],
    });
    await bidi.send('input.releaseActions', { context: ctx }).catch(() => {});
  } catch (err) {
    if (!isPrivilegedScopeBiDiError(err)) {
      throw err;
    }
    await bidi.evaluateUserActivatedSync(
      ctx,
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) throw new Error('Missing element ' + ${JSON.stringify(selector)});
        el.click();
      })()`,
    );
  }
}

function startFixtureServer(): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const isPageB = url.pathname === '/page-b';
      const title = isPageB ? 'Firefox E2E Page B' : 'Firefox E2E Page A';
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
      <p>Real-extension Firefox MV3 BiDi E2E verification page.</p>
      <a id="nav-next" href="${nextPath}">Go to ${nextPath}</a>
    </main>
  </body>
</html>`);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind Firefox E2E fixture server'));
        return;
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function createTempFirefoxProfile(): string {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctp-e2e-firefox-'));

  // Pin deterministic moz-extension:// UUID for our gecko.id and configure MV3 test prefs.
  // Intentionally DO NOT seed `extension-preferences.json` — Check 1 exercises the real
  // Firefox MV3 optional host-permissions banner (`browser.permissions.request()` ->
  // `browser.permissions.onAdded` -> `injectContentIntoOpenTabs()`), with native prompt
  // dialogs bypassed headlessly via `extensions.webextOptionalPermissionPrompts = false`.
  const uuidsJson = JSON.stringify({ [GECKO_EXTENSION_ID]: FIXED_EXTENSION_UUID });
  const userJs = [
    `user_pref("extensions.webextensions.uuids", ${JSON.stringify(uuidsJson)});`,
    `user_pref("extensions.webextensions.restrictedDomains", "");`,
    `user_pref("extensions.webextOptionalPermissionPrompts", false);`,
    `user_pref("xpinstall.signatures.required", false);`,
    `user_pref("extensions.manifestV3.enabled", true);`,
    `user_pref("datareporting.policy.dataSubmissionEnabled", false);`,
    `user_pref("toolkit.telemetry.enabled", false);`,
    `user_pref("browser.shell.checkDefaultBrowser", false);`,
    `user_pref("browser.startup.homepage_override.mstone", "ignore");`,
    `user_pref("remote.active-protocols", 1);`,
  ].join('\n');
  fs.writeFileSync(path.join(profileDir, 'user.js'), `${userJs}\n`, 'utf8');

  return profileDir;
}

async function launchFirefoxWithBiDi(
  binary: string,
  profileDir: string,
): Promise<{ proc: ChildProcess; wsUrl: string }> {
  const args = [
    '--headless',
    '--no-remote',
    '-profile',
    profileDir,
    '--remote-debugging-port=0',
    'about:blank',
  ];

  const proc = spawn(binary, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      MOZ_HEADLESS: '1',
      MOZ_DISABLE_AUTO_SAFE_MODE: '1',
      MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1',
    },
  });

  const wsUrl = await new Promise<string>((resolve, reject) => {
    let output = '';
    const timer = setTimeout(
      () => reject(new Error(`Firefox BiDi launch timeout:\n${output}`)),
      25_000,
    );
    const onData = (chunk: Buffer) => {
      output += chunk.toString('utf8');
      const m = output.match(/WebDriver BiDi listening on (ws:\/\/127\.0\.0\.1:\d+(?:\/session)?)/);
      if (m?.[1]) {
        clearTimeout(timer);
        const raw = m[1];
        resolve(raw.endsWith('/session') ? raw : `${raw}/session`);
      }
    };
    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', onData);
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Firefox exited prematurely (${String(code)}):\n${output}`));
    });
  });

  return { proc, wsUrl };
}

async function main(): Promise<void> {
  if (!fs.existsSync(path.join(DIST_FIREFOX, 'manifest.json'))) {
    throw new Error('dist/firefox/manifest.json missing — run npm run package first.');
  }

  const binary = findFirefoxBinary();
  if (!binary) {
    throw new Error(
      'No Firefox binary found for Firefox MV3 E2E verification. Set FIREFOX_BIN=/path/to/firefox.',
    );
  }

  console.log(`[e2e-firefox] Launching headless Firefox via WebDriver BiDi: ${binary}`);
  const profileDir = createTempFirefoxProfile();
  const { server, baseUrl } = await startFixtureServer();
  const { proc, wsUrl } = await launchFirefoxWithBiDi(binary, profileDir);
  const bidi = await BiDiClient.connect(wsUrl);
  let installedExtId: string | null = null;

  try {
    await bidi.send('session.new', { capabilities: {} });
    const uncaughtErrors: string[] = [];
    bidi.on('log.entryAdded', (params) => {
      if (params.level === 'error' && params.type === 'javascript') {
        uncaughtErrors.push(String(params.text ?? JSON.stringify(params)));
      }
    });
    await bidi.send('session.subscribe', { events: ['log.entryAdded'] });

    const installRes = await bidi.send('webExtension.install', {
      extensionData: { type: 'path', path: DIST_FIREFOX },
    });
    installedExtId = String(installRes.extension ?? '');
    if (installedExtId !== GECKO_EXTENSION_ID) {
      throw new Error(
        `Unexpected installed Firefox extension id "${installedExtId}" (expected "${GECKO_EXTENSION_ID}")`,
      );
    }
    console.log(`[e2e-firefox] Installed Firefox MV3 extension: ${installedExtId}`);

    const extOrigin = `moz-extension://${FIXED_EXTENSION_UUID}`;

    // -----------------------------------------------------------------------
    // Check 1: Real Firefox MV3 Optional Host-Permissions Flow (`permissions.remove` -> `onRemoved` -> `permissions.request` -> `onAdded`)
    // -----------------------------------------------------------------------
    // Note: Firefox `webExtension.install` (temporary add-on) auto-grants manifest
    // `host_permissions` by default, unlike signed AMO MV3 installs. Open Options
    // first and revoke `['http://*/*', 'https://*/*']` live so we exercise the real
    // ungranted -> banner visible -> `permissions.request()` -> `onAdded` -> open-tab
    // auto-injection path end-to-end.
    const optCtx = await openExtensionTab(bidi, extOrigin, 'ui/options/options.html');
    const httpCreated = await bidi.send('browsingContext.create', { type: 'tab' });
    const httpCtx = String(httpCreated.context ?? '');

    try {
      // 1a. Wait for Options UI to finish bootstrapping and revoke temporary-addon host permissions
      await waitUntil(
        () =>
          bidi.evaluateJson<boolean>(
            optCtx,
            `Boolean(
              document.getElementById('host-permission-banner') &&
              document.getElementById('grant-host-permission-btn') &&
              !document.getElementById('options-root')?.inert &&
              document.querySelector('#opt-flavor-grid [data-flavor="latte"]')
            )`,
          ),
        10_000,
        'Firefox Options UI mounted',
      );

      // Verify "Enable theme for all websites" lives in Websites tab and defaults to OFF,
      // then enable it so Checks 1–4 can exercise live auto-theming on 127.0.0.1.
      await bidi.evaluateJson<boolean>(
        optCtx,
        `(() => {
          document.getElementById('tab-websites').click();
          return true;
        })()`,
      );
      await waitUntil(
        () =>
          bidi.evaluateJson<boolean>(
            optCtx,
            `(async () => {
              const toggle = document.getElementById('opt-adaptive-fallback');
              const view = document.getElementById('view-websites');
              const s = (await browser.storage.local.get('catppuccin_settings')).catppuccin_settings;
              return Boolean(
                toggle && view && view.contains(toggle) && toggle.checked === false &&
                (!s || s.adaptiveFallback === false)
              );
            })()`,
          ),
        8_000,
        'Firefox Options #opt-adaptive-fallback defaults OFF in Websites tab',
      );
      await bidi.evaluateJson<boolean>(
        optCtx,
        `(() => {
          document.getElementById('opt-adaptive-fallback').click();
          return true;
        })()`,
      );
      await waitUntil(
        () =>
          bidi.evaluateJson<boolean>(
            optCtx,
            `(async () => {
              const s = (await browser.storage.local.get('catppuccin_settings')).catppuccin_settings;
              return Boolean(s && s.adaptiveFallback === true);
            })()`,
          ),
        8_000,
        'Firefox Options #opt-adaptive-fallback saved adaptiveFallback=true',
      );
      await bidi.evaluateJson<boolean>(
        optCtx,
        `(() => {
          document.getElementById('tab-theme').click();
          return true;
        })()`,
      );

      await bidi.evaluateJson<boolean>(
        optCtx,
        `(async () => {
          await browser.permissions.remove({ origins: ['http://*/*', 'https://*/*'] });
          return !(await browser.permissions.contains({ origins: ['http://*/*', 'https://*/*'] }));
        })()`,
      );

      // 1b. Confirm `#host-permission-banner` becomes visible via live `permissions.onRemoved` sync
      await waitUntil(
        () =>
          bidi.evaluateJson<boolean>(
            optCtx,
            `(async () => {
              const banner = document.getElementById('host-permission-banner');
              const btn = document.getElementById('grant-host-permission-btn');
              const granted = await browser.permissions.contains({ origins: ['http://*/*', 'https://*/*'] });
              return Boolean(banner && !banner.hidden && btn && !btn.disabled && !granted);
            })()`,
          ),
        10_000,
        'Firefox Options #host-permission-banner visible after host-permissions revoke',
      );

      // 1c. Open local fixture tab while host permissions are revoked -> must remain unthemed
      await bidi.send('browsingContext.navigate', {
        context: httpCtx,
        url: `${baseUrl}/page-a`,
        wait: 'complete',
      });
      await wait(450);

      const preGrantState = await bidi.evaluateJson<{
        hasStyle: boolean;
        flavor: string | null;
      }>(
        httpCtx,
        `({
          hasStyle: Boolean(document.getElementById('ctp-ext-style')),
          flavor: document.documentElement.getAttribute('data-ctp-flavor'),
        })`,
      );
      if (preGrantState.hasStyle || preGrantState.flavor !== null) {
        throw new Error(
          `Expected /page-a to stay unthemed before Firefox MV3 host-permissions grant: ${JSON.stringify(preGrantState)}`,
        );
      }

      // 1d. Activate Options tab and click `#grant-host-permission-btn` with a real trusted
      //     BiDi pointer click (satisfies Gecko `isHandlingUserInput` for `browser.permissions.request()`)
      await performTrustedClick(bidi, optCtx, '#grant-host-permission-btn');

      // 1e. Banner MUST hide and `browser.permissions.contains` MUST report granted
      await waitUntil(
        () =>
          bidi.evaluateJson<boolean>(
            optCtx,
            `(async () => {
              const banner = document.getElementById('host-permission-banner');
              const granted = await browser.permissions.contains({ origins: ['http://*/*', 'https://*/*'] });
              return Boolean(banner && banner.hidden && granted);
            })()`,
          ),
        10_000,
        'Firefox MV3 host permissions granted and #host-permission-banner hidden',
        async () => {
          const diag = await bidi.evaluateJson<Record<string, unknown>>(
            optCtx,
            `(async () => ({
              bannerHidden: document.getElementById('host-permission-banner')?.hidden ?? null,
              btnDisabled: document.getElementById('grant-host-permission-btn')?.disabled ?? null,
              rootInert: document.getElementById('options-root')?.inert ?? null,
              toastText: document.getElementById('options-toast')?.textContent ?? null,
              toastClass: document.getElementById('options-toast')?.className ?? null,
              containsOrigins: await browser.permissions.contains({ origins: ['http://*/*', 'https://*/*'] }),
              allPermissions: await browser.permissions.getAll(),
            }))()`,
          );
          return JSON.stringify({ ...diag, uncaughtErrors });
        },
      );

      // 1e. ALREADY-OPEN `/page-a` tab MUST be themed automatically via `permissions.onAdded` -> `injectContentIntoOpenTabs()`
      await waitUntil(
        () =>
          bidi.evaluateJson<boolean>(
            httpCtx,
            `Boolean(document.getElementById('ctp-ext-style')) && document.documentElement.getAttribute('data-ctp-flavor') === 'mocha' && getComputedStyle(document.body).backgroundColor === 'rgb(30, 30, 46)'`,
          ),
        12_000,
        'Already-open Firefox /page-a automatically themed after permissions.onAdded',
      );
      console.log(
        '[PASS] Check 1 — Firefox MV3 Optional Host Permissions: ungranted -> banner visible -> userActivation grant -> already-open /page-a auto-themed',
      );

      // -----------------------------------------------------------------------
      // Check 2: Real Firefox Options Tab (save Latte/Blue -> reload -> restore Mocha/Mauve)
      // -----------------------------------------------------------------------
      await waitUntil(
        () =>
          bidi.evaluateJson<boolean>(
            optCtx,
            `Boolean(document.querySelector('#opt-flavor-grid [data-flavor="latte"]') && document.querySelector('#opt-accent-grid [data-accent="blue"]'))`,
          ),
        10_000,
        'Firefox Options controls rendered',
      );

      await bidi.evaluateJson<boolean>(
        optCtx,
        `(() => {
          document.querySelector('#opt-flavor-grid [data-flavor="latte"]').click();
          document.querySelector('#opt-accent-grid [data-accent="blue"]').click();
          return true;
        })()`,
      );

      await waitUntil(
        () =>
          bidi.evaluateJson<boolean>(
            optCtx,
            `(async () => {
              const res = await browser.storage.local.get('catppuccin_settings');
              const s = res.catppuccin_settings;
              return Boolean(s && s.flavor === 'latte' && s.accent === 'blue');
            })()`,
          ),
        8_000,
        'Firefox Options Latte + Blue persisted to browser.storage.local',
      );

      await reloadExtensionTab(bidi, optCtx);
      await waitUntil(
        () =>
          bidi.evaluateJson<boolean>(
            optCtx,
            `document.documentElement.getAttribute('data-ctp-flavor') === 'latte' && document.documentElement.getAttribute('data-ctp-accent') === 'blue'`,
          ),
        8_000,
        'Reloaded Firefox Options displays persisted Latte + Blue',
      );

      // Restore Mocha + Mauve cleanly
      await bidi.evaluateJson<boolean>(
        optCtx,
        `(() => {
          document.querySelector('#opt-flavor-grid [data-flavor="mocha"]').click();
          document.querySelector('#opt-accent-grid [data-accent="mauve"]').click();
          return true;
        })()`,
      );
      await waitUntil(
        () =>
          bidi.evaluateJson<boolean>(
            optCtx,
            `(async () => {
              const res = await browser.storage.local.get('catppuccin_settings');
              const s = res.catppuccin_settings;
              return Boolean(s && s.flavor === 'mocha' && s.accent === 'mauve');
            })()`,
          ),
        8_000,
        'Firefox Options restored Mocha + Mauve',
      );
      console.log(
        '[PASS] Check 2 — Firefox Options Tab: Latte/Blue save -> reload persistence -> Mocha/Mauve restore',
      );

      // -----------------------------------------------------------------------
      // Check 3: Real HTTP Navigation + 0 Host Storage + Curated-Only Warm-Cache Policy & Purge
      // -----------------------------------------------------------------------
      await waitUntil(
        () =>
          bidi.evaluateJson<boolean>(
            httpCtx,
            `Boolean(document.getElementById('ctp-ext-style')) && document.documentElement.getAttribute('data-ctp-flavor') === 'mocha' && getComputedStyle(document.body).backgroundColor === 'rgb(30, 30, 46)'`,
          ),
        10_000,
        'Firefox /page-a themed in Mocha rgb(30, 30, 46)',
      );

      const pageA = await bidi.evaluateJson<{
        styleBytes: number;
        bodyBg: string;
        localLen: number;
        sessionLen: number;
      }>(
        httpCtx,
        `({
          styleBytes: (document.getElementById('ctp-ext-style')?.textContent || '').length,
          bodyBg: getComputedStyle(document.body).backgroundColor,
          localLen: localStorage.length,
          sessionLen: sessionStorage.length,
        })`,
      );
      if (pageA.localLen !== 0 || pageA.sessionLen !== 0) {
        throw new Error(
          `Firefox host storage privacy invariant violated on /page-a: local=${pageA.localLen}, session=${pageA.sessionLen}`,
        );
      }

      // Navigate via link click to /page-b
      await bidi.evaluateJson<boolean>(
        httpCtx,
        `(() => { document.getElementById('nav-next').click(); return true; })()`,
      );
      await waitUntil(
        () =>
          bidi.evaluateJson<boolean>(
            httpCtx,
            `location.pathname === '/page-b' && Boolean(document.getElementById('ctp-ext-style')) && document.documentElement.getAttribute('data-ctp-flavor') === 'mocha'`,
          ),
        10_000,
        'Firefox /page-b loaded and themed in Mocha',
      );

      const pageBStorage = await bidi.evaluateJson<{ localLen: number; sessionLen: number }>(
        httpCtx,
        `({ localLen: localStorage.length, sessionLen: sessionStorage.length })`,
      );
      if (pageBStorage.localLen !== 0 || pageBStorage.sessionLen !== 0) {
        throw new Error(
          `Firefox host storage privacy invariant violated on /page-b: ${JSON.stringify(pageBStorage)}`,
        );
      }

      // Curated-only warm-cache policy: wait past idle write timer and confirm 0 writes for non-curated 127.0.0.1
      await wait(350);
      const nonCuratedWarmKeys = await bidi.evaluateJson<string[]>(
        optCtx,
        `(async () => {
          const all = await browser.storage.session.get(null);
          return Object.keys(all).filter((k) => k.startsWith('ctp_warm_v2:http://127.0.0.1'));
        })()`,
      );
      if (nonCuratedWarmKeys.length !== 0) {
        throw new Error(
          `Firefox curated-only warm-cache policy violated on 127.0.0.1: ${JSON.stringify(nonCuratedWarmKeys)}`,
        );
      }

      // Seed a curated Mocha entry in browser.storage.session and verify flavor switch purges it cleanly
      await bidi.evaluateJson<boolean>(
        optCtx,
        `(async () => {
          const key = 'ctp_warm_v2:https://github.com:default';
          await browser.storage.session.set({
            [key]: {
              v: 2,
              extVersion: browser.runtime.getManifest().version,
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
          document.querySelector('#opt-flavor-grid [data-flavor="latte"]').click();
          return true;
        })()`,
      );
      await waitUntil(
        () =>
          bidi.evaluateJson<boolean>(
            optCtx,
            `(async () => {
              const all = await browser.storage.session.get('ctp_warm_v2:https://github.com:default');
              return !('ctp_warm_v2:https://github.com:default' in all);
            })()`,
          ),
        8_000,
        'Firefox background purged curated warm-cache entry on Mocha -> Latte switch',
      );
      // Restore Mocha cleanly
      await bidi.evaluateJson<boolean>(
        optCtx,
        `(() => { document.querySelector('#opt-flavor-grid [data-flavor="mocha"]').click(); return true; })()`,
      );
      await waitUntil(
        () =>
          bidi.evaluateJson<boolean>(
            optCtx,
            `(async () => (await browser.storage.local.get('catppuccin_settings')).catppuccin_settings?.flavor === 'mocha')()`,
          ),
        8_000,
        'Firefox restored Mocha after warm-cache purge check',
      );
      console.log(
        `[PASS] Check 3 — Firefox HTTP /page-a -> /page-b: Mocha (${pageA.styleBytes}B, bodyBg=${pageA.bodyBg}), hostStorage=0B, non-curated warmCacheKeys=0, curated purge verified`,
      );
    } finally {
      await bidi.send('browsingContext.close', { context: httpCtx }).catch(() => {});
    }

    // -----------------------------------------------------------------------
    // Check 4: Firefox MV3 Dynamic Registered Content Scripts + Live GET_STYLE_CSS
    // -----------------------------------------------------------------------
    const regScripts = await bidi.evaluateJson<string[]>(
      optCtx,
      `(async () => (await browser.scripting.getRegisteredContentScripts()).map((s) => s.id))()`,
    );
    for (const requiredId of [
      'ctp-prepaint',
      'ctp-adaptive',
      'ctp-file-icons',
      'ctp-curated-frames',
    ]) {
      if (!regScripts.includes(requiredId)) {
        throw new Error(
          `Firefox MV3 missing dynamic content script "${requiredId}". Registered: ${JSON.stringify(regScripts)}`,
        );
      }
    }

    const curatedChecks = await bidi.evaluateJson<
      Array<{ siteId: string; ok: boolean; bytes: number; hasBase: boolean }>
    >(
      optCtx,
      `(async () => {
        const targets = [
          { siteId: 'github', url: 'https://github.com/', flavor: 'mocha', accent: 'mauve', expected: '#1e1e2e' },
          { siteId: 'youtube', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', flavor: 'latte', accent: 'blue', expected: '#eff1f5' },
        ];
        const out = [];
        for (const t of targets) {
          const res = await browser.runtime.sendMessage({
            type: 'GET_STYLE_CSS',
            styleIds: [t.siteId],
            url: t.url,
            flavor: t.flavor,
            accent: t.accent,
            oledCrust: false,
          });
          const css = typeof res?.css === 'string' ? res.css : '';
          out.push({
            siteId: t.siteId,
            ok: Boolean(res?.ok),
            bytes: css.length,
            hasBase: css.toLowerCase().includes(t.expected),
          });
        }
        return out;
      })()`,
    );
    for (const check of curatedChecks) {
      if (!check.ok || check.bytes < 500 || !check.hasBase) {
        throw new Error(`Firefox live GET_STYLE_CSS failed: ${JSON.stringify(check)}`);
      }
    }
    console.log(
      `[PASS] Check 4 — Firefox MV3 Dynamic Scripts & Curated GET_STYLE_CSS: scripts=[${regScripts.join(', ')}], curated=${curatedChecks.map((c) => `${c.siteId}:${c.bytes}B`).join(', ')}`,
    );

    // -----------------------------------------------------------------------
    // Check 5: Real Firefox Popup Page
    // -----------------------------------------------------------------------
    const popCtx = await openExtensionTab(bidi, extOrigin, 'ui/popup/popup.html');
    try {
      await waitUntil(
        () =>
          bidi.evaluateJson<boolean>(
            popCtx,
            `document.querySelectorAll('#flavor-grid [role="radio"]').length === 4 && document.querySelectorAll('#accent-grid [role="radio"]').length === 14`,
          ),
        8_000,
        'Firefox Popup controls rendered',
      );
      const popState = await bidi.evaluateJson<{
        flavor: string | null;
        globalChecked: boolean;
      }>(
        popCtx,
        `({
          flavor: document.documentElement.getAttribute('data-ctp-flavor'),
          globalChecked: Boolean(document.getElementById('global-enabled-toggle')?.checked),
        })`,
      );
      if (popState.flavor !== 'mocha' || !popState.globalChecked) {
        throw new Error(`Unexpected Firefox Popup state: ${JSON.stringify(popState)}`);
      }
      console.log(
        `[PASS] Check 5 — Firefox Popup Page: flavor=${popState.flavor}, globalEnabled=${popState.globalChecked}`,
      );
    } finally {
      await bidi.send('browsingContext.close', { context: popCtx }).catch(() => {});
    }

    if (uncaughtErrors.length > 0) {
      throw new Error(`Uncaught JS errors in Firefox MV3 session: ${JSON.stringify(uncaughtErrors)}`);
    }
    await bidi.send('browsingContext.close', { context: optCtx }).catch(() => {});
    console.log('\nReal-extension Firefox MV3 E2E verification PASSED (5/5 live BiDi checks, 0 JS errors).');
  } finally {
    if (installedExtId) {
      await bidi.send('webExtension.uninstall', { extension: installedExtId }).catch(() => {});
    }
    await bidi.send('session.end', {}).catch(() => {});
    bidi.close();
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
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Ignore transient temp profile locks after Firefox exit.
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
