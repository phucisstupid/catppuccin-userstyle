/**
 * Shared Chrome DevTools Protocol (CDP) client & local Chromium discovery helpers
 * used across `tests/e2e-extension.ts`, `tests/visual-verify.ts`,
 * `tests/youtube-live-audit.ts`, and `tests/options-screenshots.ts`.
 *
 * Zero external dependencies — uses Node's built-in `WebSocket`, `node:fs`, `node:net`.
 */

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export interface CdpMessage {
  id?: number;
  method?: string;
  sessionId?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

export interface CdpTargetInfo {
  id?: string;
  targetId?: string;
  type: string;
  title?: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

export interface FindChromiumOptions {
  /**
   * When `true`, skips `chrome-headless-shell` (which cannot load MV3 extensions
   * via `--load-extension`) and prioritizes Chrome for Testing / Playwright Chromium /
   * Chromium ahead of branded Google Chrome (which removed `--load-extension` in 137+).
   */
  readonly requireFullChrome?: boolean;
}

export function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Reserve an ephemeral free TCP port on `127.0.0.1`.
 */
export function findFreePort(host = '127.0.0.1'): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, host, () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to allocate ephemeral TCP port')));
        return;
      }
      const { port } = addr;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

/**
 * Locate a local Chromium / Chrome for Testing binary, prioritizing:
 * 1. `process.env.CHROME_BIN`
 * 2. Playwright caches (`~/Library/Caches/ms-playwright` & `~/.cache/ms-playwright`)
 * 3. System Chromium / Chrome for Testing / Brave / Google Chrome paths
 */
export function findChromiumBinary(
  options: FindChromiumOptions = {},
): string | null {
  const requireFullChrome = Boolean(options.requireFullChrome);
  const candidates: string[] = [];

  if (process.env.CHROME_BIN && process.env.CHROME_BIN.trim()) {
    candidates.push(process.env.CHROME_BIN.trim());
  }

  const home = os.homedir();
  const cacheDirs = [
    path.join(home, 'Library', 'Caches', 'ms-playwright'),
    path.join(home, '.cache', 'ms-playwright'),
  ];

  for (const cacheDir of cacheDirs) {
    if (!fs.existsSync(cacheDir)) continue;
    const entries = fs.readdirSync(cacheDir).sort().reverse();
    for (const entry of entries) {
      if (!requireFullChrome && entry.startsWith('chromium_headless_shell-')) {
        candidates.push(
          path.join(
            cacheDir,
            entry,
            'chrome-headless-shell-mac-arm64',
            'chrome-headless-shell',
          ),
          path.join(
            cacheDir,
            entry,
            'chrome-headless-shell-mac-x64',
            'chrome-headless-shell',
          ),
          path.join(cacheDir, entry, 'chrome-linux', 'headless_shell'),
          path.join(
            cacheDir,
            entry,
            'chrome-headless-shell-linux64',
            'chrome-headless-shell',
          ),
        );
      }
      if (entry.startsWith('chromium-')) {
        candidates.push(
          path.join(
            cacheDir,
            entry,
            'chrome-mac-arm64',
            'Google Chrome for Testing.app',
            'Contents',
            'MacOS',
            'Google Chrome for Testing',
          ),
          path.join(
            cacheDir,
            entry,
            'chrome-mac-x64',
            'Google Chrome for Testing.app',
            'Contents',
            'MacOS',
            'Google Chrome for Testing',
          ),
          path.join(cacheDir, entry, 'chrome-linux', 'chrome'),
          path.join(cacheDir, entry, 'chrome-linux64', 'chrome'),
        );
      }
    }
  }

  // Prefer unbranded Chromium / Brave ahead of branded Google Chrome
  // (branded Chrome 137+ removed `--load-extension`).
  candidates.push(
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
  );

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export class CdpClient {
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
    Array<(params: Record<string, unknown>, sessionId?: string) => void>
  >();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (evt) => {
      const text = typeof evt.data === 'string' ? evt.data : String(evt.data);
      const msg = JSON.parse(text) as CdpMessage;
      if (msg.id !== undefined) {
        const handler = this.pending.get(msg.id);
        if (handler) {
          this.pending.delete(msg.id);
          if (msg.error) {
            handler.reject(
              new Error(`CDP ${msg.error.code}: ${msg.error.message}`),
            );
          } else {
            handler.resolve(msg.result ?? {});
          }
        }
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) ?? []) {
          fn(msg.params ?? {}, msg.sessionId);
        }
      }
    });
  }

  public static connect(wsUrl: string): Promise<CdpClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      ws.addEventListener('open', () => resolve(new CdpClient(ws)));
      ws.addEventListener('error', (err) =>
        reject(new Error(`CDP WebSocket error: ${String(err)}`)),
      );
    });
  }

  public send(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const payload: Record<string, unknown> = { id, method };
      if (params !== undefined) payload.params = params;
      if (sessionId !== undefined) payload.sessionId = sessionId;
      this.ws.send(JSON.stringify(payload));
    });
  }

  public on(
    method: string,
    fn: (params: Record<string, unknown>, sessionId?: string) => void,
  ): void {
    const list = this.listeners.get(method) ?? [];
    list.push(fn);
    this.listeners.set(method, list);
  }

  public async evaluate<T>(
    expression: string,
    sessionId?: string,
  ): Promise<T> {
    const res = await this.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sessionId,
    );
    const ex = res.exceptionDetails as
      | { text?: string; exception?: { description?: string } }
      | undefined;
    if (ex) {
      throw new Error(
        ex.exception?.description ?? ex.text ?? 'Runtime.evaluate exception',
      );
    }
    const result = res.result as { value?: T } | undefined;
    return result?.value as T;
  }

  public close(): void {
    this.ws.close();
  }
}
