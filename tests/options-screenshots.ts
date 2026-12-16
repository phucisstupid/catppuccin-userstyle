/**
 * Local Headless Chromium Settings UI Before/After Screenshot Capture Tool.
 *
 * Serves `dist/chrome/` on localhost and captures uniform 1280x800@2x PNGs
 * of every Options view in both Mocha (Mauve) and Latte (Blue).
 *
 * Usage:
 *   npx tsx tests/options-screenshots.ts before
 *   npx tsx tests/options-screenshots.ts after
 */

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const ROOT = process.cwd();
const DIST_CHROME = path.join(ROOT, 'dist', 'chrome');
const OUT_DIR = process.env.OUT_DIR ?? path.join(ROOT, '.tmp', 'ui-screenshots');
const ROUND2_QA_DIR = process.env.OUT_DIR ?? path.join(ROOT, '.tmp', 'round2-qa');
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

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

function findChromiumBinary(): string {
  const pw = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
  const candidates: string[] = [];
  if (fs.existsSync(pw)) {
    for (const entry of fs.readdirSync(pw).sort().reverse()) {
      if (entry.startsWith('chromium_headless_shell-')) {
        candidates.push(
          path.join(pw, entry, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'),
          path.join(pw, entry, 'chrome-headless-shell-mac-x64', 'chrome-headless-shell'),
        );
      }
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
        );
      }
    }
  }
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('No local Chromium binary found.');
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
      ws.addEventListener('error', (err) => reject(new Error(String(err))));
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

  close(): void {
    this.ws.close();
  }
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function startServer(): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      const rel = reqUrl.pathname.replace(/^\/+/, '');
      const abs = path.resolve(DIST_CHROME, rel);
      if (!abs.startsWith(DIST_CHROME) || !fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': MIME_TYPES[path.extname(abs)] ?? 'application/octet-stream' });
      fs.createReadStream(abs).pipe(res);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') return reject(new Error('Bind failed'));
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function launchBrowser(binary: string): Promise<{
  proc: ChildProcess;
  debugPort: number;
  userDataDir: string;
}> {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctp-opt-shots-'));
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
  if (path.basename(binary) === 'chrome-headless-shell') args.shift();

  const proc = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const debugPort = await new Promise<number>((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error(buf)), 15_000);
    proc.stderr?.on('data', (c: Buffer) => {
      buf += c.toString('utf8');
      const m = buf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (m?.[1]) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
  });
  return { proc, debugPort, userDataDir };
}

interface ShotJob {
  urlPath: string;
  filename: string;
  vpW: number;
  vpH: number;
  afterLoadJs?: string;
}

async function main(): Promise<void> {
  const arg = process.argv[2] ?? 'before';
  const isRound2Qa = arg === 'round2-qa';
  const isPopup = arg === 'popup-before' || arg === 'popup-after';
  const mode = arg === 'after' || arg === 'popup-after' ? 'after' : 'before';
  const outDir = isRound2Qa ? ROUND2_QA_DIR : OUT_DIR;

  const vpW = isPopup ? 460 : VIEWPORT_WIDTH;
  const vpH = isPopup ? 640 : VIEWPORT_HEIGHT;

  const flavors = [
    { flavor: 'mocha', accent: 'mauve' },
    { flavor: 'latte', accent: 'blue' },
  ] as const;

  let jobs: ShotJob[];
  if (isRound2Qa) {
    jobs = [
      ...flavors.map(({ flavor, accent }) => ({
        urlPath: `/ui/popup/popup.html?flavor=${flavor}&accent=${accent}&host=github.com`,
        filename: `popup-${flavor}.png`,
        vpW: 460,
        vpH: 640,
      })),
      ...(['theme', 'websites', 'advanced'] as const).flatMap((tab) =>
        flavors.map(({ flavor, accent }) => ({
          urlPath: `/ui/options/options.html?flavor=${flavor}&accent=${accent}&tab=${tab}`,
          filename: `options-${tab}-${flavor}.png`,
          vpW: VIEWPORT_WIDTH,
          vpH: VIEWPORT_HEIGHT,
        })),
      ),
      ...flavors.map(({ flavor, accent }) => ({
        urlPath: `/ui/options/options.html?flavor=${flavor}&accent=${accent}&tab=icons`,
        filename: `options-icons-on-${flavor}.png`,
        vpW: VIEWPORT_WIDTH,
        vpH: VIEWPORT_HEIGHT,
      })),
      ...flavors.map(({ flavor, accent }) => ({
        urlPath: `/ui/options/options.html?flavor=${flavor}&accent=${accent}&tab=icons`,
        filename: `options-icons-off-${flavor}.png`,
        vpW: VIEWPORT_WIDTH,
        vpH: VIEWPORT_HEIGHT,
        afterLoadJs: `(() => {
          const el = document.getElementById('opt-icons-enabled');
          if (el && el.checked) {
            el.click();
          }
          return document.getElementById('view-icons')?.classList.contains('is-icons-disabled') ?? false;
        })()`,
      })),
    ];
  } else if (isPopup) {
    jobs = flavors.map(({ flavor, accent }) => ({
      urlPath: `/ui/popup/popup.html?flavor=${flavor}&accent=${accent}&host=github.com`,
      filename: `${mode}-popup-${flavor}.png`,
      vpW,
      vpH,
    }));
  } else {
    jobs = (
      mode === 'before'
        ? (['appearance', 'sites', 'icons', 'adaptive', 'backup'] as const)
        : (['theme', 'websites', 'icons', 'advanced'] as const)
    ).flatMap((tab) =>
      flavors.map(({ flavor, accent }) => ({
        urlPath: `/ui/options/options.html?flavor=${flavor}&accent=${accent}&tab=${tab}`,
        filename: `${mode}-options-${tab}-${flavor}.png`,
        vpW,
        vpH,
      })),
    );
  }

  const binary = findChromiumBinary();
  const { server, baseUrl } = await startServer();
  const { proc, debugPort, userDataDir } = await launchBrowser(binary);

  try {
    fs.mkdirSync(outDir, { recursive: true });
    for (const job of jobs) {
      const target = (await (
        await fetch(`http://127.0.0.1:${debugPort}/json/new?about%3Ablank`, { method: 'PUT' })
      ).json()) as { id: string; webSocketDebuggerUrl: string };

      const cdp = await CdpClient.connect(target.webSocketDebuggerUrl);
      const errors: string[] = [];
      try {
        await cdp.send('Page.enable');
        await cdp.send('Runtime.enable');
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: job.vpW,
          height: job.vpH,
          deviceScaleFactor: 2,
          mobile: false,
        });
        cdp.on('Runtime.consoleAPICalled', (p) => {
          if (p.type === 'error') errors.push(JSON.stringify(p.args));
        });
        cdp.on('Runtime.exceptionThrown', (p) => {
          errors.push(JSON.stringify(p.exceptionDetails));
        });

        const loaded = new Promise<void>((r) => cdp.on('Page.loadEventFired', () => r()));
        await cdp.send('Page.navigate', {
          url: `${baseUrl}${job.urlPath}`,
        });
        await Promise.race([loaded, wait(5000)]);
        await wait(350);

        if (job.afterLoadJs) {
          const evalRes = await cdp.send('Runtime.evaluate', {
            expression: job.afterLoadJs,
            returnByValue: true,
          });
          const val = (evalRes.result as { value?: unknown } | undefined)?.value;
          if (val !== true) {
            throw new Error(`${job.filename} afterLoadJs assertion failed: ${JSON.stringify(val)}`);
          }
          await wait(200);
        }

        if (errors.length > 0) {
          throw new Error(`${job.filename} console/page errors: ${errors.join('; ')}`);
        }

        const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
        const outPath = path.join(outDir, job.filename);
        fs.writeFileSync(outPath, Buffer.from(String(shot.data ?? ''), 'base64'));
        console.log(`[CAPTURED] ${outPath}`);
      } finally {
        cdp.close();
        await fetch(`http://127.0.0.1:${debugPort}/json/close/${target.id}`).catch(() => {});
      }
    }
  } finally {
    const exitPromise = new Promise<void>((r) => {
      if (proc.exitCode !== null) return r();
      proc.once('exit', () => r());
      setTimeout(r, 1500);
    });
    proc.kill('SIGTERM');
    await exitPromise;
    server.close();
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // ignore
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
